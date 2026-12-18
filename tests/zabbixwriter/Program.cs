using System.Text.Json;
using System.Text.Json.Nodes;
using Cmdb2Monitoring.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using ZabbixRequests2Api.Kafka;
using ZabbixRequests2Api.Processing;
using ZabbixRequests2Api.Zabbix;
using static WriterFixture;

var passed = 0;

async Task Check(string title, Func<WriterFixture, Task> test)
{
    await test(new WriterFixture());
    Console.WriteLine($"PASS {title}");
    passed++;
}

static void Expect(bool condition, string message)
{
    if (!condition) throw new InvalidOperationException(message);
}

static void Refused(WriterFixture api, ZabbixProcessingResult result, string reason)
{
    Expect(!result.Success && result.ErrorCode == reason, $"Expected {reason}, got {result.ErrorCode}: {result.ErrorMessage}");
    Expect(!result.ZabbixRequestSent && !ZabbixBindingEventPublisher.ShouldPublish(result), "Refusal reported as a write");
    Expect(api.Writes.Count == 0 && api.GroupCalls == 0, "Rejected request had side effects");
}

foreach (var operation in new[] { "create", "fallback.update", "fallback.delete" })
{
    await Check($"{operation}: identity is mandatory", async api =>
    {
        foreach (var bad in new[] { null, "", "v1:abc", Identity.ToUpperInvariant(), Identity + "0", Identity.Replace("v1:", "v2:") })
        {
            var result = await api.Process(operation, identity: bad);
            Refused(api, result, bad is null ? "missing_host_identity" : "invalid_host_identity");
        }
        Expect(api.Lookups.Count == 0, "Invalid identity triggered a lookup");
    });

    await Check($"{operation}: reject ambiguous or contradictory tags", async api =>
    {
        api.Rows = [Existing(), Existing("24")];
        Refused(api, await api.Process(operation), "host_identity_ambiguous");
        api.Rows = [Existing(tags: [Marker(), Marker(Other)])];
        Refused(api, await api.Process(operation), "host_identity_conflict");
        api.Rows = [Existing(tags: [])];
        Refused(api, await api.Process(operation), "host_identity_conflict");
        api.Rows = [Existing(tags: [Marker(Other)])];
        Refused(api, await api.Process(operation), "host_identity_conflict");
    });

    await Check($"{operation}: never touch protected host", async api =>
    {
        api.Rows = [Existing(tags: [Marker(), new { tag = "cmdb2monitoring:aggregate", value = "true" }])];
        Refused(api, await api.Process(operation), "protected_aggregate_host");
        api.Rows = [Existing(host: "cmdb2monitoring-suppression-aggregates")];
        Refused(api, await api.Process(operation), "protected_aggregate_host");
    });

    await Check($"{operation}: name alone is never authority", async api =>
    {
        api.Collision = "host";
        Refused(api, await api.Process(operation, createOnMissing: true), "host_name_conflict");
        Expect(api.Lookups.Count == 2, "Expected tag lookup before name check");
    });
}

foreach (var operation in new[] { "create", "update", "fallback.update", "fallback.delete" })
{
    await Check($"{operation}: reject reserved tags before lookup", async api =>
    {
        foreach (var key in new[] { Tag, " " + Tag.ToUpperInvariant() + " " })
        {
            var result = await api.Process(operation, edit: (payload, meta) =>
            {
                var target = operation.StartsWith("fallback") ? meta["fallbackUpdateParams"]! : payload;
                target["tags"] = JsonSerializer.SerializeToNode(new[] { new { tag = key, value = Identity } });
            });
            Refused(api, result, "reserved_host_tag");
        }
        Expect(api.Lookups.Count == 0, "Override triggered a lookup");
    });
}

await Check("reject tag override in fallback create params", async api =>
{
    Refused(api, await api.Process("fallback.update", createOnMissing: true, edit: (_, meta) =>
        meta["fallbackCreateParams"]!["tags"] = JsonSerializer.SerializeToNode(new[] { Marker(Other) })), "reserved_host_tag");
});

await Check("reject alternate tag collection casing before merge", async api =>
{
    Refused(api, await api.Process("update", edit: (payload, _) =>
        payload["Tags"] = JsonSerializer.SerializeToNode(new[] { Marker(Other) })), "invalid_tags");
});

await Check("create without caller tags", async api =>
{
    var result = await api.Process("create", edit: (payload, _) => payload.AsObject().Remove("tags"));
    Expect(result.Success && api.Writes.Single().Params.GetProperty("tags")[0].GetProperty("value").GetString() == Identity,
        "Missing injected identity");
});

foreach (var operation in new[] { "create", "fallback.update" })
{
    await Check($"{operation}: inject identity and preserve caller tags", async api =>
    {
        var result = await api.Process(operation, createOnMissing: true);
        Expect(result.Success && result.Method == "host.create" && result.ZabbixRequestSent, "Create failed");
        Expect(result.Host == "new" && result.ZabbixHostId == "42", "Wrong create binding");
        var write = api.Writes.Single();
        Expect(write.Method == "host.create" && write.Identity == Identity, "Lost metadata on rewrite");
        var tags = write.Params.GetProperty("tags").EnumerateArray().ToArray();
        Expect(tags.Length == 2 && tags.Single(t => t.GetProperty("tag").GetString() == Tag)
            .GetProperty("value").GetString() == Identity, "Wrong identity tag");
        Expect(!write.ZabbixJson.Contains("\"cmdb2monitoring\""), "Metadata leaked to API");
        Expect(api.Lookups.Count == 3 && api.GroupCalls == 2, "Incomplete checks or dynamic group resolution");
    });

    await Check($"{operation}: visible name conflict blocks group creation", async api =>
    {
        api.Collision = "name";
        Refused(api, await api.Process(operation, createOnMissing: true), "host_name_conflict");
    });
}

await Check("replay after lost binding: use real host and ID, no mutation", async api =>
{
    var first = await api.Process("create");
    Expect(first.Success && !first.IsCreateReplay && ZabbixBindingEventPublisher.ShouldPublish(first), "Initial binding");
    api.Rows = [Existing(host: "renamed")];
    var replay = await api.Process("create");
    Expect(replay.Success && replay.IsCreateReplay && !replay.ZabbixRequestSent, "Not a read-only replay");
    Expect(replay.Host == "renamed" && replay.ZabbixHostId == "42" && replay.Method == "host.create", "Wrong replay target");
    Expect(replay.SourceClass == "Server" && replay.SourceCardId == "7" && replay.HostProfileName == "mgmt"
        && !replay.IsMainProfile && ZabbixBindingEventPublisher.ShouldPublish(replay), "Binding not restored");
    Expect(api.Writes.Count == 1 && api.GroupCalls == 2 && api.Lookups.Count == 4, "Replay mutated Zabbix");
    var binding = ZabbixBindingEventPublisher.BuildPayload(replay, new()
    {
        Topic = "requests",
        Message = new() { Key = "7:mgmt", Headers = new() }
    }, "zabbix.host.binding.created", "active");
    var data = JsonNode.Parse(binding)!;
    Expect(data["zabbixHostName"]!.GetValue<string>() == "renamed" && data["zabbixHostId"]!.GetValue<string>() == "42",
        "Binding payload lost actual Zabbix identity");
});

await Check("lost create response: retry restores binding without second create", async api =>
{
    api.LoseCreateResponse = true;
    var result = await api.Process("create");
    Expect(result.IsCreateReplay && result.Host == "actual" && ZabbixBindingEventPublisher.ShouldPublish(result)
        && api.Writes.Count == 1 && api.GroupCalls == 2, "Write retry duplicated create");
});

foreach (var operation in new[] { "create", "update", "fallback.update", "fallback.delete" })
{
    await Check($"{operation}: preserve dependency IDs through retry, rewrite and refusal", async api =>
    {
        const string recalculationId = "aaf2d13b-ba56-433c-9eeb-fe2b4a4fa41d";
        const string correlationId = "d2c68ccd-b925-4bee-8928-b92ad13c473d";
        static void Join(JsonNode payload, JsonObject metadata)
        {
            metadata["recalculationId"] = recalculationId;
            metadata["correlationId"] = correlationId;
        }

        if (operation == "create") api.LoseCreateResponse = true;
        else if (operation != "fallback.update") api.Rows = [Existing()];
        var success = await api.Process(operation, createOnMissing: true, edit: Join);
        Expect(success.Success && success.HostProfileName == "mgmt" && success.RecalculationId == recalculationId
            && success.CorrelationId == correlationId, "Lost dependency identifiers");
        var write = api.Writes.Single();
        Expect(write.RecalculationId == recalculationId && write.CorrelationId == correlationId
            && !write.ZabbixJson.Contains(recalculationId) && !write.ZabbixJson.Contains(correlationId), "Bad mutation metadata");
        if (operation == "create") Expect(success.IsCreateReplay, "Expected replay");

        api.Rows = [Existing(tags: [Marker(Other)])];
        var denied = await api.Process(operation, edit: Join);
        Expect(!denied.Success && denied.ErrorCode == "host_identity_conflict" && denied.RecalculationId == recalculationId
            && denied.CorrelationId == correlationId && denied.HostProfileName == "mgmt", "Lost rejection metadata");
    });
}

await Check("name lookup error is not a mutation failure", async api =>
{
    api.FailNameLookup = true;
    var failed = await api.Process("create");
    Refused(api, failed, "lookup_error");
    Expect(api.Lookups.Count == 2 && failed.ErrorMessage!.Contains("host.get"), "Wrong lookup stage");
});

await Check("configured naming creates on update once and recovers the binding on replay", async api =>
{
    Refused(api, await api.Process("fallback.update"), "host_not_found");
    var created = await api.Process("fallback.update", createOnMissing: true, configured: true);
    Expect(created.Success && created.Method == "host.create" && created.ZabbixHostId == "42"
        && ZabbixBindingEventPublisher.ShouldPublish(created), "New binding not published");
    api.Rows = [Existing()];
    var replay = await api.Process("fallback.update", createOnMissing: true, configured: true);
    Expect(replay.Success && replay.Method == "host.update" && replay.ZabbixHostId == "42"
        && ZabbixBindingEventPublisher.ShouldPublish(replay), "Update lost recovered binding");
    Expect(api.Writes.Count(write => write.Method == "host.create") == 1, "Replay created a duplicate");
});

await Check("invalid calculated names forbid creation but allow identity recovery", async api =>
{
    static void Invalid(JsonNode payload, JsonObject metadata) => metadata["fallbackCreateParams"]!["host"] = "bad/name";
    Refused(api, await api.Process("fallback.update", createOnMissing:true, configured:true, edit:Invalid), "invalid_host_name");
    api.Rows = [Existing()];
    var updated = await api.Process("fallback.update", createOnMissing:true, configured:true, edit:Invalid);
    Expect(updated.Success && !api.Writes.Single().Params.TryGetProperty("host",out _), "Invalid name used on update");
});

await Check("an absent stored host ID never becomes a create", async api =>
{
    Refused(api, await api.Process("update", createOnMissing:true, configured:true), "host_binding_not_found");
});

foreach (var operation in new[] { "update", "fallback.update" })
{
    await Check($"{operation}: no rename keeps real host, ID and tags", async api =>
    {
        api.Rows = [Existing(tags: [Marker(), new { tag = "manual", value = "keep" }])];
        var result = await api.Process(operation, configured: true);
        Expect(result.Success && result.Method == "host.update" && result.Host == "actual" && result.ZabbixHostId == "42", "Wrong binding");
        var payload = api.Writes.Single().Params;
        Expect(!payload.TryGetProperty("host", out _) && payload.GetProperty("hostid").GetString() == "42", "Incorrect update");
        var tags = payload.GetProperty("tags").EnumerateArray().ToArray();
        Expect(tags.Length == 3 && tags.Any(t => t.GetProperty("value").GetString() == Identity), "Lost existing tags");
        Expect(api.Lookups.Count == 1, "Unexpected name lookup");
    });

    await Check($"{operation}: allow same-ID rename, block other owner before groups", async api =>
    {
        api.Rows = [Existing()];
        api.Collision = "name";
        var refused = await api.Process(operation, rename: true);
        Refused(api, refused, "host_name_conflict");
        Expect(refused.Host == "actual", "Rejected rename recorded desired name");
        api.CollisionId = "42";
        var result = await api.Process(operation, rename: true);
        Expect(result.Success && result.Host == "new" && result.ZabbixHostId == "42", "Rename failed");
        Expect(api.Writes.Single().Params.GetProperty("hostid").GetString() == "42", "Wrong rename target");
    });
}

foreach (var operation in new[] { "update", "delete" })
{
    await Check($"{operation}: explicit ID does not allow deleting untagged hosts", async api =>
    {
        api.Rows = [Existing(tags: [Marker(Other)])];
        Refused(api, await api.Process(operation), "host_identity_conflict");
        Refused(api, await api.Process(operation, identity: null), operation == "update" ? "host_identity_conflict" : "missing_host_identity");
        api.Rows = [Existing("77")];
        Refused(api, await api.Process(operation), operation == "update" ? "host_binding_not_found" : "host_not_found");
        api.Rows = [Existing(tags: [])];
        if (operation == "delete")
        {
            Refused(api, await api.Process(operation), "host_identity_conflict");
            return;
        }
        var result = await api.Process(operation, identity: null);
        Expect(result.Success && result.Host == "actual" && api.Writes.Count == 1, "Explicit ID rejected");
        Expect(!api.Writes.Single().ZabbixJson.Contains(Tag), "Claimed untagged host");
    });
}

static Task<ZabbixProcessingResult> Lifecycle(WriterFixture api, string action, string reason)
{
    api.RpcId = new string('a',64);
    return api.Process("get",edit:(payload, meta) =>
    {
        payload.AsObject().Clear();
        payload["limit"] = 2;
        payload["tags"] = JsonSerializer.SerializeToNode(new[] { new { tag="cmdb2monitoring.identity", value=Identity, @operator=1 } });
        meta["eventType"] = reason == "entity_deleted" ? "delete" : "update";
        meta["lifecycle"] = JsonSerializer.SerializeToNode(new
        {
            operationId = api.RpcId, revision = new string('b',64), action, reason, boundId = "42"
        });
    });
}

await Check("disable preserves binding and tags; only an automatic disable recovers", async api =>
{
    api.Rows = [Existing()];
    var disabled = await Lifecycle(api,"disable","profile_condition_failed");
    Expect(disabled.Success && !ZabbixBindingEventPublisher.ShouldPublish(disabled), "Disable rewrote binding");
    var write = api.Writes.Single();
    Expect(write.Method == "host.update" && write.Params.EnumerateObject().Count()==3
        && write.Params.GetProperty("status").GetInt32()==1 && write.Params.GetProperty("tags").GetArrayLength()==2,
        "Expected status and tag only");
    api.Rows = [Existing(tags:[Marker(),new {tag="cmdb2monitoring.disabled",value="profile_condition_failed"}],status:"1")];
    await Lifecycle(api,"disable","profile_condition_failed");
    Expect(api.Writes.Count==1,"Duplicate disable");
    await api.Process("update", edit:(payload, _) => payload["status"]=1);
    Expect(api.Writes.Last().ZabbixJson.Contains("cmdb2monitoring.disabled"), "Lost automatic marker");
    var restored = await api.Process("update");
    Expect(restored.Success && restored.LifecycleOutcome=="recovered"
        && !api.Writes.Last().ZabbixJson.Contains("cmdb2monitoring.disabled"), "Failed recovery");
    api.Rows = [Existing(status:"1")];
    await api.Process("update");
    Expect(!api.Writes.Last().Params.TryGetProperty("status",out _), "Reset a manual disable");
});
await Check("delete requires identity and approval unless the CI was deleted", async api =>
{
    api.Rows = [Existing(tags:[])];
    Refused(api,await Lifecycle(api,"disable","entity_deleted"),"host_identity_conflict");
    api.Rows = [Existing()];
    Refused(api,await Lifecycle(api,"delete","no_template_rule_matched"),"lifecycle_unavailable");
    var result=await Lifecycle(api,"delete","entity_deleted");
    Expect(result.Success && ZabbixBindingEventPublisher.ShouldPublish(result) && api.Writes.Single().Method=="host.delete","Missing delete");
});

await Check("fallback delete uses verified ID, not name", async api =>
{
    api.Rows = [Existing()];
    var result = await api.Process("fallback.delete", edit: (payload, _) => payload.AsObject().Remove("filter"));
    Expect(result.Success && result.Host == "actual" && result.ZabbixHostId == "42", "Wrong delete result");
    var write = api.Writes.Single();
    Expect(write.Method == "host.delete" && write.Params[0].GetString() == "42" && api.Lookups.Count == 1, "Wrong delete");
});

await Check("plain host.get still requires a bounded filter", async api =>
{
    Refused(api, await api.Process("get", edit: (payload, _) => payload.AsObject().Remove("filter")), "missing_host_filter");
    Expect(api.Lookups.Count == 0, "Unbounded host.get");
});

await Check("eventless CMDB fallbacks cannot start an identity lookup", async api =>
{
    foreach (var operation in new[] { "fallback.update", "fallback.delete" })
    {
        var result = await api.Process(operation, createOnMissing: operation == "fallback.update",
            edit: (_, metadata) => metadata.Remove("eventType"));
        Refused(api, result, "event_route_mismatch");
    }
    Expect(api.Lookups.Count == 0, "Missing CMDB event triggered a lookup");
});

await Check("malformed or failed lookup cannot authorize create", async api =>
{
    api.Rows = [Existing("0")];
    Refused(api, await api.Process("create"), "invalid_host_lookup");
    api.Rows = [new { hostid = "42", host = "actual", name = "Visible" }];
    Refused(api, await api.Process("create"), "invalid_host_lookup");
    foreach (var json in new[] { "{}", "not json", """{"jsonrpc":"2.0","id":17,"result":null}""",
        """{"jsonrpc":"2.0","id":17,"result":[{}]}""",
        """{"jsonrpc":"2.0","id":17,"result":[{"hostid":"42","host":"old"}]}""" })
    {
        api.LookupFailure = new(true, json, null, null);
        Refused(api, await api.Process("create"), "invalid_host_lookup");
    }
    api.LookupFailure = ZabbixApiCallResult.Failed("denied", "Lookup failed");
    var failed = await api.Process("create");
    Refused(api, failed, "denied");
    Expect(failed.ErrorMessage!.Contains("host.get"), "Lookup error reported as mutation");
});

foreach (var operation in new[] { "create", "fallback.update" })
{
    await Check($"{operation}: every empty lookup requires a matching JSON-RPC envelope", async api =>
    {
        foreach (var stage in new[] { 1, 2, 3 })
        foreach (var json in new[]
        {
            """{"id":17,"result":[]}""",
            """{"jsonrpc":2.0,"id":17,"result":[]}""",
            """{"jsonrpc":"1.0","id":17,"result":[]}""",
            """{"jsonrpc":"2.0","result":[]}""",
            """{"jsonrpc":"2.0","id":null,"result":[]}""",
            """{"jsonrpc":"2.0","id":"17","result":[]}""",
            """{"jsonrpc":"2.0","id":18,"result":[]}""",
            """{"jsonrpc":"2.0","id":18,"id":17,"result":[]}""",
            """{"jsonrpc":"2.0","id":17,"error":null,"result":[]}"""
        })
        {
            api.Lookups.Clear();
            api.LookupFailureAt = stage;
            api.LookupFailure = new(true, json, null, null);
            Refused(api, await api.Process(operation, createOnMissing: true), "invalid_host_lookup");
            Expect(api.Lookups.Count == stage, "Wrong lookup stage");
        }
    });
}

await Check("lookup string IDs are case-sensitive and preserved", async api =>
{
    api.RpcId = "String-ID";
    api.LookupFailure = new(true, """{"jsonrpc":"2.0","id":"string-id","result":[]}""", null, null);
    Refused(api, await api.Process("create"), "invalid_host_lookup");
    api.LookupFailure = null;
    Expect((await api.Process("create")).Success && api.Writes.Single().RequestId == "String-ID", "String id lost");
});

foreach (var level in new[] { "Off", "Basic", "Verbose" })
{
    await Check($"{level}: writer joins dependency responses, preserves direct and protects logs", async _ =>
    {
        using var pipeline = new WriterPipeline(level);
        const string create = """
            {"jsonrpc":"2.0","id":17,"method":"host.create",
             "cmdb2monitoring":{"identity":"v1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
               "sourceClass":"private-class","hostProfile":"private-profile","sourceCardId":"private-card"},
             "params":{"host":"private-host","groups":[{"groupid":"10"}],"templates":[{"templateid":"1"}],
               "interfaces":[{"ip":"private-ip"}],"inventory":{"contact":"private-contact"},
               "macros":[{"macro":"{$TOKEN}","value":"private-value","type":1}]}}
            """;
        const string rpcError = """{"jsonrpc":"2.0","id":17,"method":"usermacro.get","params":{}}""";
        foreach (var (json, code) in new (string, string?)[]
        {
            (create, null),
            ("""{"jsonrpc":"2.0","id":17,"method":"private-method","params":{}}""", "unsupported_method"),
            (rpcError, "zabbix_api_error"),
            ("""{"jsonrpc":"2.0","id":17,"method":"proxy.get","params":{}}""", "zabbix_api_error"),
            ("""{"private-duplicate":1,"private-duplicate":2}""", "invalid_json")
        })
        {
            var attemptId = Guid.NewGuid().ToString();
            var requestId = Guid.NewGuid().ToString();
            var response = await pipeline.Process(json, attemptId, requestId);
            Expect(response["recalculationId"]?.ToString() == WriterPipeline.RecalculationId
                && response["attemptId"]?.ToString() == attemptId && response["requestId"]?.ToString() == requestId
                && response["correlationId"]?.ToString() == "private-correlation"
                && response["hostProfile"]?.ToString() == "private-profile", "Dependency join mismatch");
            Expect(response["success"]!.GetValue<bool>() == (code is null) && response["errorCode"]?.ToString() == code
                && response["errorMessage"] is null && !response.ContainsKey("zabbixResponse"), "Unsafe dependency response");
        }

        var incomplete = await pipeline.Process(rpcError, Guid.NewGuid().ToString(), "private-invalid");
        Expect(incomplete["attemptId"] is null && incomplete["requestId"] is null, "Invalid pair joined by RPC id");
        var direct = await pipeline.Process(rpcError, Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), dependency: false);
        Expect(!direct.ContainsKey("recalculationId") && !direct.ContainsKey("attemptId") && direct["requestId"]!.ToString() == "17"
            && direct["errorCode"]!.ToString() == "private-code" && direct.ContainsKey("zabbixResponse"), "Direct response changed");
        Expect(pipeline.Binding?["requestId"]?.ToString() == "17"
            && pipeline.Binding["zabbixHostName"]?.ToString() == "private-host", "Binding contract changed");

        var logs = pipeline.Logs;
        Expect(logs.Contains("Zabbix HTTP retry") && logs.Contains("HttpRequestException")
            && logs.Contains("Published Zabbix binding event") && logs.Contains("Skipping invalid JSON"), "Missing log coverage");
        Expect(logs.Contains("ExtendedDebug Basic") == (level != "Off")
            && logs.Contains("ExtendedDebug Verbose") == (level == "Verbose"), "Debug gating failed");
        Expect(!logs.Contains("private-") && !logs.Contains(Identity) && !logs.Contains("jsonrpc")
            && !logs.Contains("KafkaPayload") && !logs.Contains("zabbixHostName"), "Writer leaked sensitive data");
    });
}

foreach (var method in new[] { "host.create", "host.update", "host.delete" })
{
    await Check($"{method}: accept only a matching, complete mutation acknowledgement", async _ =>
    {
        using var pipeline = new WriterPipeline("Verbose");
        var reader = new ZabbixRequestReader();
        var parameters = method switch
        {
            "host.create" => """{"host":"new"}""",
            "host.update" => """{"hostid":"42"}""",
            _ => """["42"]"""
        };
        var request = reader.Read("7", JsonSerializer.Serialize(new { jsonrpc = "2.0", method, id = 17,
            @params = JsonNode.Parse(parameters) }));
        foreach (var bad in new[]
        {
            "not JSON", "[]", "{}",
            """{"id":17,"result":{"hostids":["42"]}}""",
            """{"jsonrpc":2.0,"id":17,"result":{"hostids":["42"]}}""",
            """{"jsonrpc":"1.0","id":17,"result":{"hostids":["42"]}}""",
            """{"jsonrpc":"2.0","result":{"hostids":["42"]}}""",
            """{"jsonrpc":"2.0","id":"17","result":{"hostids":["42"]}}""",
            """{"jsonrpc":"2.0","id":18,"result":{"hostids":["42"]}}""",
            """{"jsonrpc":"2.0","id":18,"id":17,"result":{"hostids":["42"]}}""",
            """{"jsonrpc":"2.0","id":17,"error":null,"result":{"hostids":["42"]}}""",
            """{"jsonrpc":"2.0","id":17,"result":{}}""",
            """{"jsonrpc":"2.0","id":17,"result":{"hostids":"42"}}""",
            """{"jsonrpc":"2.0","id":17,"result":{"hostids":[]}}""",
            """{"jsonrpc":"2.0","id":17,"result":{"hostids":[null]}}""",
            """{"jsonrpc":"2.0","id":17,"result":{"hostids":["0"]}}""",
            """{"jsonrpc":"2.0","id":17,"result":{"hostids":["-1"]}}""",
            """{"jsonrpc":"2.0","id":17,"result":{"hostids":["42","43"]}}"""
        })
        {
            pipeline.MutationResponse = bad;
            var failure = await pipeline.Client.ExecuteAsync(request, CancellationToken.None);
            Expect(!failure.Success && failure.ErrorCode == "invalid_host_response", $"Accepted {bad}");
        }
        pipeline.MutationResponse = """{"jsonrpc":"2.0","id":17,"result":{"hostids":["43"]}}""";
        Expect((await pipeline.Client.ExecuteAsync(request, CancellationToken.None)).Success == (method == "host.create"),
            "Wrong host ID accepted or new ID denied");
        pipeline.MutationResponse = """{"jsonrpc":"2.0","id":17,"result":{"hostids":[42]}}""";
        Expect((await pipeline.Client.ExecuteAsync(request, CancellationToken.None)).Success, "Matching host ID rejected");
        pipeline.MutationResponse = """{"jsonrpc":"2.0","id":17,"error":{"code":-32602,"message":"invalid params"}}""";
        Expect((await pipeline.Client.ExecuteAsync(request, CancellationToken.None)).ErrorCode == "-32602", "RPC error lost");
    });
}

await Check("host.delete: all requested IDs must appear exactly once", async _ =>
{
    using var pipeline = new WriterPipeline("Off");
    var request = new ZabbixRequestReader().Read("7",
        """{"jsonrpc":"2.0","id":"op","method":"host.delete","params":["42","43"]}""");
    foreach (var ids in new[] { new[] { "43", "42" }, ["42"], ["42", "42"], ["42", "44"] })
    {
        pipeline.MutationResponse = JsonSerializer.Serialize(new { jsonrpc = "2.0", id = "op", result = new { hostids = ids } });
        Expect((await pipeline.Client.ExecuteAsync(request, CancellationToken.None)).Success == (ids[0] == "43"),
            "Wrong delete acknowledgement");
    }
});

await Check("malformed mutation receipt is a failure without binding or blind retry", async _ =>
{
    using var pipeline = new WriterPipeline("Basic") { MutationResponse = "not JSON" };
    var receipt = await pipeline.Process("""
        {"jsonrpc":"2.0","id":17,"method":"host.create",
         "cmdb2monitoring":{"identity":"v1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","sourceClass":"CI"},
         "params":{"host":"new","interfaces":[{}],"groups":[{"groupid":"1"}],"templates":[{"templateid":"1"}]}}
        """, Guid.NewGuid().ToString(), Guid.NewGuid().ToString());
    Expect(!receipt["success"]!.GetValue<bool>() && receipt["errorCode"]!.ToString() == "invalid_host_response"
        && receipt["zabbixRequestSent"]!.GetValue<bool>() && receipt["zabbixHostId"] is null
        && pipeline.MutationCalls == 1 && !pipeline.Output.Sent.Any(item => item.Topic == "bindings"), "False success or replay");
});

await Check("failed receipt at 10 stops the consumer before 11; restart uses Kafka position", async _ =>
{
    using var failed = new WriterPipeline("Basic");
    failed.Output.FailResponse = true;
    try
    {
        await failed.Consume(10, 11);
        throw new Exception("Failed receipt did not stop consumer");
    }
    catch (InvalidOperationException ex) when (ex.Message.Contains("before the next Kafka offset")) { }
    Expect(failed.Input.Closed && failed.Input.Committed.Count == 0 && failed.Input.Pending.Single().Offset.Value == 11
        && !failed.Logs.Contains("private-receipt-failure"), "Lost or leaked failed receipt");
    using var restarted = new WriterPipeline("Basic");
    await restarted.Consume(10, 11);
    Expect(restarted.Input.Committed.SequenceEqual([10L, 11L]) && restarted.Input.Closed
        && restarted.Output.Sent.Count(item => item.Topic == "responses") == 2, "Restart skipped a receipt");
    var config = new KafkaInputOptions { SecurityProtocol = "Plaintext" }.BuildConsumerConfig();
    Expect(config.EnableAutoCommit == false && config.EnableAutoOffsetStore == false
        && !new KafkaOutputOptions { Acks = "None" }.HasValidAcks(), "Unsafe offset or receipt configuration");
});

await Check("Writer rejects conflicting event metadata before a mutation", async _ =>
{
    using var pipeline = new WriterPipeline("Basic");
    var response = await pipeline.Process("""
        {"jsonrpc":"2.0","id":17,"method":"host.delete","params":["42"],"cmdb2monitoring":{"eventType":"update"}}
        """, Guid.NewGuid().ToString(), Guid.NewGuid().ToString());
    Expect(response["errorCode"]?.ToString() == "event_route_mismatch"
        && !response["zabbixRequestSent"]!.GetValue<bool>() && pipeline.MutationCalls == 0 && !pipeline.Output.Sent.Any(item => item.Topic == "bindings"), "Mutation escaped route check");
});

await Check("writer rejects eventless create-on-miss but standalone host.get remains valid", async _ =>
{
    using var pipeline = new WriterPipeline("Basic");
    var lookup = JsonNode.Parse("""
        {"jsonrpc":"2.0","id":17,"method":"host.get","params":{"filter":{"host":["new"]}},
         "cmdb2monitoring":{"identity":"v1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
           "sourceClass":"CI","fallbackForMethod":"host.update","createOnUpdateWhenMissing":true,
           "fallbackCreateParams":{"host":"new","name":"New","interfaces":[{}],
             "groups":[{"groupid":"1"}],"templates":[{"templateid":"1"}]}}}
        """)!.AsObject();
    async Task<JsonObject> Send(bool dependency) =>
        await pipeline.Process(lookup.ToJsonString(), Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), dependency);
    foreach (var dependency in new[] { true, false })
    {
        var denied = await Send(dependency);
        Expect(denied["errorCode"]?.ToString() == "event_route_mismatch"
            && !denied["zabbixRequestSent"]!.GetValue<bool>() && pipeline.MutationCalls == 0
            && !pipeline.Output.Sent.Any(item => item.Topic == "bindings"), "Missing event authorized a mutation");
    }
    lookup.Remove("cmdb2monitoring");
    var standalone = await Send(false);
    Expect(standalone["success"]!.GetValue<bool>() && standalone["zabbixRequestSent"]!.GetValue<bool>()
        && pipeline.MutationCalls == 0, "Plain JSON-RPC host.get was blocked");
});

await Check("DLQ protects malformed JSON, nested secrets and exception text while retaining coordinates", async _ =>
{
    using var pipeline = new WriterPipeline("Verbose");
    foreach (var json in new[]
    {
        null!,
        """{"password":"sensitive-invalid","unterminated":""",
        """{"jsonrpc":"2.0","id":17,"method":"proxy.get","params":{"tls_psk":"sensitive-psk","macros":[{"value":"sensitive-macro"}]}}"""
    })
    {
        var receipt = await pipeline.Process(json, Guid.NewGuid().ToString(), Guid.NewGuid().ToString());
        var letter = pipeline.Letters.Last();
        var summary = JsonNode.Parse(letter["originalPayload"]!.GetValue<string>())!;
        Expect(!letter.ToString().Contains("sensitive-") && !letter.ToString().Contains("private-exception")
            && summary["redacted"]!.GetValue<bool>() && summary["sha256"]!.ToString().Length == 64
            && letter["inputTopic"]!.ToString() == "requests" && letter["inputKey"]!.ToString() == "private-key"
            && letter["inputOffset"]!.ToString() == receipt["input"]!["offset"]!.ToString()
            && letter["errorCode"]!.ToString() == receipt["errorCode"]!.ToString(), "Unsafe DLQ or lost metadata");
    }
    Expect(pipeline.Letters.Count() == 3, "Missing DLQ message");
});

Console.WriteLine($"{passed} writer scenarios passed.");

sealed class WriterFixture : IZabbixClient
{
    public const string Tag = "cmdb2monitoring.identity";
    public const string Identity = "v1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    public const string Other = "v1:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";
    public object[] Rows { get; set; } = [];
    public string? Collision { get; set; }
    public string CollisionId { get; set; } = "99";
    public ZabbixApiCallResult? LookupFailure { get; set; }
    public int? LookupFailureAt { get; set; }
    public object RpcId { get; set; } = 17;
    public bool LoseCreateResponse { get; set; }
    public bool FailNameLookup { get; set; }
    public List<ZabbixRequestDocument> Lookups { get; } = [];
    public List<ZabbixRequestDocument> Writes { get; } = [];
    public int GroupCalls { get; private set; }
    private bool byIdentity;

    public static object Marker(string value = Identity) => new { tag = Tag, value };
    public static object Existing(string id = "42", string host = "actual", object[]? tags = null, string status = "0") =>
        new { hostid = id, host, name = "Visible", status, tags = tags ?? [Marker()] };

    public async Task<ZabbixProcessingResult> Process(string operation, string? identity = Identity,
        bool createOnMissing = false, bool configured = false, bool rename = false,
        Action<JsonNode, JsonObject>? edit = null)
    {
        var fallback = operation.StartsWith("fallback.");
        byIdentity = fallback || operation is "create" or "get";
        var method = fallback ? "host.get" : $"host.{operation}";
        var create = JsonSerializer.SerializeToNode(new
        {
            host = "new", name = "New visible",
            groups = new[] { new { name = "dynamic", createIfMissing = true } },
            templates = new[] { new { templateid = "1" } },
            interfaces = new[] { new { ip = "192.0.2.1" } },
            tags = new[] { new { tag = "env", value = "lab" } }
        })!.AsObject();
        var update = new JsonObject
        {
            ["tags"] = create["tags"]!.DeepClone(),
            ["hostid"] = fallback ? "999" : "42",
            ["status"] = 0
        };
        if (rename)
        {
            update["host"] = "new";
            update["name"] = "New visible";
            update["groups"] = create["groups"]!.DeepClone();
        }

        var metadata = new JsonObject
        {
            ["host"] = "new", ["identity"] = identity, ["sourceClass"] = "Server",
            ["sourceCardId"] = "7", ["hostProfile"] = "mgmt", ["isMainProfile"] = false,
            ["configuredHostNaming"] = configured
        };
        if (identity is null) metadata.Remove("identity");
        if (fallback)
        {
            metadata["eventType"] = operation.Split('.')[1];
            metadata["fallbackForMethod"] = "host." + operation.Split('.')[1];
            metadata["createOnUpdateWhenMissing"] = createOnMissing;
            metadata["fallbackCreateParams"] = create;
            metadata["fallbackUpdateParams"] = update;
        }

        JsonNode payload = method switch
        {
            "host.create" => create,
            "host.update" => update,
            "host.delete" => new JsonArray("42"),
            _ => new JsonObject { ["filter"] = new JsonObject { ["host"] = new JsonArray("new") } }
        };
        edit?.Invoke(payload, metadata);
        var json = JsonSerializer.Serialize(new { jsonrpc = "2.0", method, @params = payload, id = RpcId, cmdb2monitoring = metadata });
        var options = Options.Create(new ZabbixOptions { ValidateHostGroups = false, ValidateTemplates = false });
        var reader = new ZabbixRequestReader();
        using var worker = new KafkaZabbixRequestWorker(
            Options.Create(new KafkaOptions()), Options.Create(new ProcessingOptions { RetryDelayMs = 0 }), reader,
            new ZabbixRequestValidator(this, options), new ZabbixDynamicHostGroupResolver(this, options, reader),
            this, null!, null!, null!, null!, new Cmdb2Monitoring.Metrics.ServiceMetrics(), null!,
            Options.Create(new ExtendedDebugLoggingOptions()), NullLogger<KafkaZabbixRequestWorker>.Instance);
        return await worker.ProcessRequestWithRetryAsync(reader.Read("7:mgmt", json), CancellationToken.None);
    }

    public Task<ZabbixApiCallResult> ExecuteAsync(ZabbixRequestDocument request, CancellationToken token)
    {
        if (request.Method != "host.get")
        {
            Writes.Add(request);
            if (LoseCreateResponse && request.Method == "host.create")
            {
                Rows = [Existing()];
                throw new HttpRequestException("response lost");
            }
            return Task.FromResult(new ZabbixApiCallResult(true, """{"result":{"hostids":["42"]}}""", null, null));
        }

        Lookups.Add(request);
        var query = request.Params;
        object[] rows;
        if (query.TryGetProperty("filter", out var filter))
        {
            if (FailNameLookup) return Task.FromResult(ZabbixApiCallResult.Failed("lookup_error", "Name lookup denied"));
            var field = filter.EnumerateObject().Single().Name;
            rows = Collision == field ? [new { hostid = CollisionId }] : [];
        }
        else
        {
            if (query.GetProperty("selectTags").GetArrayLength() != 2) throw new Exception("Missing tag verification");
            if (byIdentity)
            {
                var marker = query.GetProperty("tags").EnumerateArray().Single();
                if (marker.GetProperty("tag").GetString() != Tag || marker.GetProperty("value").GetString() != Identity
                    || marker.GetProperty("operator").GetInt32() != 1 || query.TryGetProperty("hostids", out _))
                    throw new Exception("Not an exact identity lookup");
            }
            else if (query.GetProperty("hostids")[0].GetString() != "42") throw new Exception("Wrong ID lookup");
            rows = Rows;
        }
        if (LookupFailure is not null && (LookupFailureAt is null || LookupFailureAt == Lookups.Count))
            return Task.FromResult(LookupFailure);
        return Task.FromResult(new ZabbixApiCallResult(true,
            JsonSerializer.Serialize(new { jsonrpc = "2.0", id = request.Id, result = rows }), null, null));
    }

    public Task<IReadOnlyDictionary<string, string>> GetHostGroupIdsByNameAsync(IReadOnlyCollection<string> names, CancellationToken token)
    {
        GroupCalls++;
        return Task.FromResult<IReadOnlyDictionary<string, string>>(new Dictionary<string, string>());
    }

    public Task<string> CreateHostGroupAsync(string name, CancellationToken token)
    {
        GroupCalls++;
        return Task.FromResult("10");
    }

    public Task<HashSet<string>> GetExistingHostGroupIdsAsync(IReadOnlyCollection<string> ids, CancellationToken token)
        => throw new NotSupportedException();

    public Task<IReadOnlyDictionary<string, ZabbixTemplateInfo>> GetTemplateInfosAsync(IReadOnlyCollection<string> ids, CancellationToken token)
        => throw new NotSupportedException();
}
