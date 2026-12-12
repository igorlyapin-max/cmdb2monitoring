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

await Check("name lookup error is not a mutation failure", async api =>
{
    api.FailNameLookup = true;
    var failed = await api.Process("create");
    Refused(api, failed, "lookup_error");
    Expect(api.Lookups.Count == 2 && failed.ErrorMessage!.Contains("host.get"), "Wrong lookup stage");
});

await Check("configured naming forbids create-on-update", async api =>
{
    Refused(api, await api.Process("fallback.update", createOnMissing: true, configured: true), "host_not_found");
    Refused(api, await api.Process("fallback.update"), "host_not_found");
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
    await Check($"{operation}: explicit ID may address untagged host only or exact identity", async api =>
    {
        api.Rows = [Existing(tags: [Marker(Other)])];
        Refused(api, await api.Process(operation), "host_identity_conflict");
        Refused(api, await api.Process(operation, identity: null), "host_identity_conflict");
        api.Rows = [Existing("77")];
        Refused(api, await api.Process(operation), "host_not_found");
        api.Rows = [Existing(tags: [])];
        var result = await api.Process(operation, identity: null);
        Expect(result.Success && result.Host == "actual" && api.Writes.Count == 1, "Explicit ID rejected");
        Expect(!api.Writes.Single().ZabbixJson.Contains(Tag), "Claimed untagged host");
    });
}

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

await Check("malformed or failed lookup cannot authorize create", async api =>
{
    api.Rows = [Existing("0")];
    Refused(api, await api.Process("create"), "invalid_host_lookup");
    api.Rows = [new { hostid = "42", host = "actual", name = "Visible" }];
    Refused(api, await api.Process("create"), "invalid_host_lookup");
    foreach (var json in new[] { "{}", "not json", "{\"result\":null}", "{\"result\":[{}]}", "{\"result\":[{\"hostid\":\"42\",\"host\":\"old\"}]}" })
    {
        api.LookupFailure = new(true, json, null, null);
        Refused(api, await api.Process("create"), "invalid_host_lookup");
    }
    api.LookupFailure = ZabbixApiCallResult.Failed("denied", "Lookup failed");
    var failed = await api.Process("create");
    Refused(api, failed, "denied");
    Expect(failed.ErrorMessage!.Contains("host.get"), "Lookup error reported as mutation");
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
    public bool LoseCreateResponse { get; set; }
    public bool FailNameLookup { get; set; }
    public List<ZabbixRequestDocument> Lookups { get; } = [];
    public List<ZabbixRequestDocument> Writes { get; } = [];
    public int GroupCalls { get; private set; }
    private bool byIdentity;

    public static object Marker(string value = Identity) => new { tag = Tag, value };
    public static object Existing(string id = "42", string host = "actual", object[]? tags = null) =>
        new { hostid = id, host, name = "Visible", tags = tags ?? [Marker()] };

    public async Task<ZabbixProcessingResult> Process(string operation, string? identity = Identity,
        bool createOnMissing = false, bool configured = false, bool rename = false,
        Action<JsonNode, JsonObject>? edit = null)
    {
        var fallback = operation.StartsWith("fallback.");
        byIdentity = fallback || operation == "create";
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
        var json = JsonSerializer.Serialize(new { jsonrpc = "2.0", method, @params = payload, id = 17, cmdb2monitoring = metadata });
        var options = Options.Create(new ZabbixOptions { ValidateHostGroups = false, ValidateTemplates = false });
        var reader = new ZabbixRequestReader();
        using var worker = new KafkaZabbixRequestWorker(
            Options.Create(new KafkaOptions()), Options.Create(new ProcessingOptions { RetryDelayMs = 0 }), reader,
            new ZabbixRequestValidator(this, options), new ZabbixDynamicHostGroupResolver(this, options, reader),
            this, null!, null!, null!, null!, null!, null!,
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
        return Task.FromResult(LookupFailure ?? new ZabbixApiCallResult(true,
            JsonSerializer.Serialize(new { result = rows }), null, null));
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
