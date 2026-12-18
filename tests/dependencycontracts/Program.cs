extern alias Writer;

using System.Text;
using System.Text.Json.Nodes;
using Confluent.Kafka;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Writer::Cmdb2Monitoring.Logging;
using Writer::ZabbixRequests2Api.Kafka;
using Writer::ZabbixRequests2Api.Zabbix;
using static TestIds;

var passed = 0;

async Task Check(string name, Func<Task> scenario)
{
    await scenario();
    Console.WriteLine($"PASS {name}");
    passed++;
}

static void Expect(bool ok, string message)
{
    if (!ok) throw new InvalidOperationException(message);
}

static string Header(Message<string, string> message, string key)
{
    if (!message.Headers.TryGetLastBytes(key, out var bytes)) throw new Exception($"Missing {key}");
    return Encoding.UTF8.GetString(bytes);
}

const string related = """{"triggerType":"related","eventType":"update","className":"Office","id":11,"password":"secret"}""";

await Check("related events: identifiers only and separate stable key", async () =>
{
    await using var webhook = new WebhookFixture();
    foreach (var operation in new[] { "create", "update", "delete" })
    {
        var accepted = await webhook.Post(related.Replace("update", operation));
        var (topic, message) = webhook.Kafka.Sent.Last();
        var body = JsonNode.Parse(message.Value)!.AsObject();
        Expect(accepted["topic"]!.GetValue<string>() == "related" && topic == "related" && message.Key == "Office:11", "Bad routing");
        Expect(body.Count == 6 && body["source"]!.ToString() == "cmdbuild" && body["triggerType"]!.ToString() == "related"
            && body["eventType"]!.ToString() == operation && body["className"]!.ToString() == "Office"
            && body["id"]!.ToString() == "11" && body["correlationId"]!.ToString() == Correlation, "Unexpected related schema");
        Expect(!message.Value.Contains("secret") && Header(message, "correlationId") == Correlation, "Unsafe payload");
    }
});

await Check("disabled related topic is an accepted no-op, never normal traffic", async () =>
{
    await using var webhook = new WebhookFixture("  ");
    var response = await webhook.Post(related);
    Expect(response["reason"]!.ToString() == "dependencies_disabled" && webhook.Kafka.Sent.Count == 0, "Disabled topic leak");
});

await Check("related correlation is a stable UUID even when caller header is not", async () =>
{
    await using var webhook = new WebhookFixture();
    var accepted = await webhook.Post(related.Replace("11", "\"12345678901234567890\""), correlation: "invalid");
    var record = webhook.Kafka.Sent.Single().Message;
    var id = accepted["correlationId"]!.ToString();
    Expect(Guid.TryParse(id, out var uuid) && uuid != Guid.Empty && Header(record, "correlationId") == id
        && JsonNode.Parse(record.Value)!["correlationId"]!.ToString() == id && record.Key == "Office:12345678901234567890",
        "Inconsistent UUID or loss of card id precision");
});

await Check("reject internal trigger injection and malformed related identities", async () =>
{
    await using var webhook = new WebhookFixture();
    foreach (var bad in new[]
    {
        related.Replace("related", "dependency"),
        related.Replace("triggerType", "TriggerTYPE").Replace("related", " DEPENDENCY "),
        related.Replace("related", "manual"),
        related.Replace("update", "unknown"), related.Replace("Office", " "),
        related.Replace("11", "null"), related.Replace("11", "false"),
        related.Replace("11", "-11"), related.Replace("11", "1.1"), related.Replace("11", "\"invalid\""),
        related.Replace("11", new string('1', 21)), related.Replace("Office", new string('A', 129)),
        """{"triggerType":"related","id":"1","eventType":"update"}""",
        """{"triggerType":"dependency","triggerType":"direct"}"""
    })
        await webhook.Post(bad, 400);
    Expect(webhook.Kafka.Sent.Count == 0, "Invalid webhook published");
});

await Check("only explicit all-technical changes or a binding class are ignored", async () =>
{
    await using var webhook = new WebhookFixture();
    var update = JsonNode.Parse("""{"eventType":"update","id":"7","className":"Server","zabbix_main_hostid":"10"}""")!.AsObject();
    foreach (var fields in new[] { """["zabbix_main_hostid"]""", """["auditTime","zabbix_main_hostid"]""" })
    {
        update["changedFields"] = JsonNode.Parse(fields);
        await webhook.Post(update.ToJsonString());
    }
    await webhook.Post(related.Replace("Office", "CustomBinding"));
    await webhook.Post("""{"eventType":"create","card":{"className":"CustomBinding","id":"11"}}""");
    Expect(webhook.Kafka.Sent.Count == 0, "Technical event escaped");
    async Task ExpectNormal()
    {
        var before = webhook.Kafka.Sent.Count;
        await webhook.Post(update.ToJsonString());
        Expect(webhook.Kafka.Sent.Count == before + 1, "Normal event dropped");
        var (topic, message) = webhook.Kafka.Sent.Last();
        Expect(topic == "normal" && message.Key == "7"
            && JsonNode.DeepEquals(JsonNode.Parse(message.Value)!["payload"], update), "Normal event modified");
    }
    foreach (var fields in new[] { "null", "[]", "{}", "\"auditTime\"", "[null]", "[1]", "[\"\"]",
        """["auditTime","business"]""", """["auditTime",null]""", """[{"name":"auditTime"}]""" })
    {
        update["changedFields"] = JsonNode.Parse(fields);
        await ExpectNormal();
    }
    update.Remove("changedFields");
    await ExpectNormal();
    foreach (var operation in new[] { "create", "delete" })
    {
        update["eventType"] = operation;
        update["changedFields"] = new JsonArray("auditTime");
        await ExpectNormal();
    }
});

await Check("converter: profile identity, enabled casing, class operands and domain paths", ConverterRulesChecks.Schema);
await Check("converter: reserved payload alias, fallback key and TriggerType data", ConverterRulesChecks.TriggerAliases);
await Check("converter: Basic and Verbose exclude card values, request URIs and exceptions", DiagnosticChecks.Redaction);
await Check("converter: only host names in direct and fallback mutations conflict", ConverterRulesChecks.MutationNames);
await Check("converter: malformed rendered route values are mismatches, not exceptions", ConverterRulesChecks.RenderedRoutes);

await Check("manual update uses every eligible profile and reports its request", async () =>
{
    var fixture = new ConversionFixture();
    var input = ConversionFixture.Event();
    input["entityType"] = "Server";
    input["receivedAt"] = "2026-12-01T10:00:00Z";
    input["rulesRevision"] = fixture.Revision;
    var errors = CmdbKafka2Zabbix.Rules.ConversionRulesSchemaValidator.Validate(
        System.Text.Json.JsonSerializer.Serialize(fixture.Rules, System.Text.Json.JsonSerializerOptions.Web), fixture.Rules);
    Expect(errors.Count == 0, string.Join("; ", errors));
    input["triggerType"] = "manual";
    await fixture.Process(input);
    var result = JsonNode.Parse(fixture.Kafka.Sent.Last().Message.Value)!;
    Expect(result["profiles"]!.AsArray().Count == 3 && result["profiles"]![0]!["profile"]!.ToString() == "main"
        && result["profiles"]![2]!["reason"]!.ToString() == "no_template_rule_matched"
        && result["profiles"]![1]!["profile"]!.ToString() == "mgmt"
        && result["profiles"]![1]!["requestId"]!.ToString() == result["requestIds"]![1]!.ToString(),
        "Manual operation profile results missing");
    var partial = new ConversionFixture { Bindings = new PartialBindings() };
    await partial.Process(input);
    var mixed = JsonNode.Parse(partial.Kafka.Sent.Last().Message.Value)!;
    var update = partial.Kafka.Sent.First().Message;
    Expect(partial.Kafka.Sent.Count == 2 && Header(update, "method") == "host.update"
        && mixed["profiles"]![0]!["requestId"]!.ToString() == Header(update, "requestId")
        && mixed["profiles"]![1]!["reason"]!.ToString() == "host_binding_lookup_failed",
        "An unreadable secondary binding must not discard the confirmed primary host");
    fixture.Revision = new string('b', 64);
    await fixture.Process(input);
    Expect(fixture.Kafka.Sent.Count == 4 &&
        JsonNode.Parse(fixture.Kafka.Sent.Last().Message.Value)!["reasons"]![0]!.ToString() == "manual_rules_changed",
        "Replay under a different revision must only emit a failure summary");
    foreach (var field in new[] { "rulesRevision", "entityType", "receivedAt" })
    {
        var invalid = input.DeepClone().AsObject();
        invalid.Remove(field);
        var rejected = new ConversionFixture();
        await rejected.Process(invalid);
        Expect(rejected.Kafka.Sequence.Contains("dlq") && rejected.Kafka.Sent.Count == 0, field);
    }
});

await Check("dependency: replay preserves recalculation, isolates attempts and confirmed request IDs", async () =>
{
    var fixture = new ConversionFixture();
    var input = ConversionFixture.Event();
    input["attemptId"] = Correlation;
    input["requestId"] = Correlation;
    await fixture.Process(input);
    await fixture.Process(input, "different-header");
    Expect(fixture.Kafka.Sequence.SequenceEqual(new[] { "requests", "requests", "summaries", "commit",
        "requests", "requests", "summaries", "commit" }), "Delivery sequence");
    var ids = new HashSet<Guid> { Guid.Empty, Guid.Parse(Correlation), Guid.Parse(Recalculation) };
    foreach (var batch in fixture.Kafka.Sent.Chunk(3))
    {
        foreach (var item in batch)
        {
            Expect(Header(item.Message, "recalculationId") == Recalculation
                && Header(item.Message, "correlationId") == Correlation, "Correlation changed on replay");
        }
        var summary = batch[2].Message;
        var value = JsonNode.Parse(summary.Value)!.AsObject();
        var attempt = value["attemptId"]!.GetValue<string>();
        var requests = value["requestIds"]!.AsArray();
        Expect(value["published"]!.GetValue<int>() == requests.Count
            && requests.Select(item => item!.GetValue<Guid>()).Distinct().Count() == requests.Count,
            "Published must equal the exact number of unique request IDs");
        Expect(Guid.TryParseExact(attempt, "D", out var attemptId) && ids.Add(attemptId)
            && requests.Count == 2, "Invalid attempt or request count");
        foreach (var (index, profile) in new[] { (0, "main"), (1, "mgmt") })
        {
            var message = batch[index].Message;
            var id = Header(message, "requestId");
            Expect(value["profiles"]![index]!["profile"]!.ToString() == profile &&
                value["profiles"]![index]!["requestId"]!.ToString() == id, "Profile request mismatch");
            Expect(Header(message, "attemptId") == attempt && requests[index]!.GetValue<string>() == id
                && Guid.TryParseExact(id, "D", out var requestId) && ids.Add(requestId), "Attempt/request mismatch");
            Expect(!message.Value.Contains(attempt) && !message.Value.Contains(id), "Request IDs must be header-only");
            var request = new ZabbixRequestReader().Read(message.Key, message.Value);
            Expect(request.Method == "host.get" && request.FallbackForMethod == "host.update"
                && request.CreateOnUpdateWhenMissing && request.FallbackCreateParams.GetProperty("host").GetString() == profile + "-7"
                && request.Identity?.Length == 67, "Recalculation without a binding must allow safe creation for each profile.");
            Expect(message.Key == "7:" + profile && Header(message, "hostProfile") == profile
                && request.HostProfileName == profile && request.SourceCardId == "7" && request.SourceClass == "Server"
                && request.CorrelationId == Correlation && request.RecalculationId == Recalculation, "Bad writer contract");
            Expect(!request.ZabbixJson.Contains(Recalculation), "Join metadata escaped to Zabbix");
        }

        Expect(summary.Key == Recalculation && value.Count == 8 && value["recalculationId"]!.ToString() == Recalculation
            && value["correlationId"]!.ToString() == Correlation && value["published"]!.GetValue<int>() == 2
            && value["skipped"]!.GetValue<int>() == 1 && value["reasons"]![0]!.ToString() == "no_template_rule_matched", "Summary");
    }
});

await Check("converter: interleaved writer responses match only the originating summary", async () =>
{
    var fixture = new ConversionFixture();
    await fixture.Process(ConversionFixture.Event());
    await fixture.Process(ConversionFixture.Event());
    var batches = fixture.Kafka.Sent.Chunk(3).ToArray();
    var captured = new RecordingKafka();
    var writer = new ZabbixResponsePublisher(captured.Producer,
        Options.Create(new KafkaOptions { Output = new KafkaOutputOptions { Topic = "responses" } }),
        Options.Create(new ExtendedDebugLoggingOptions()), NullLogger<ZabbixResponsePublisher>.Instance);

    foreach (var (batch, index) in new[] { (1, 0), (0, 1), (0, 0), (1, 1) })
    {
        var message = batches[batch][index].Message;
        var request = new ZabbixRequestReader().Read(message.Key, message.Value);
        var result = ZabbixProcessingResult.FromApiResult(request, new(true, """{"result":[]}""", null, null));
        await writer.PublishAsync(result, new ConsumeResult<string, string>
        {
            Topic = "requests", Message = message, Partition = 0, Offset = batch * 2 + index
        }, CancellationToken.None);
        var response = JsonNode.Parse(captured.Sent.Last().Message.Value)!;
        var summary = JsonNode.Parse(batches[batch][2].Message.Value)!;
        Expect(response["recalculationId"]!.ToString() == Recalculation
            && response["attemptId"]!.ToString() == summary["attemptId"]!.ToString()
            && response["requestId"]!.ToString() == summary["requestIds"]![index]!.ToString(),
            "Response does not match its converter attempt");
    }
});

await Check("lifecycle: actual converter payload to writer, 12 combinations", LifecycleContract.Verify);

await Check("full skip reports only safe codes and no fabricated request", async () =>
{
    var fixture = new ConversionFixture { Rules = ConversionFixture.Profiles(suppressed: true) };
    await fixture.Process(ConversionFixture.Event());
    var summary = fixture.Kafka.Sent.Single().Message;
    var body = JsonNode.Parse(summary.Value)!;
    Expect(fixture.Kafka.Sequence.SequenceEqual(new[] { "summaries", "commit" }) && fixture.State?.OutputPublished == false,
        "Full skip committed too early");
    Expect(body["published"]!.GetValue<int>() == 0 && body["skipped"]!.GetValue<int>() == 1
        && body["requestIds"]!.AsArray().Count == 0 && body["attemptId"]!.GetValue<Guid>() != Guid.Empty
        && body["reasons"]![0]!.ToString() == "monitoring_suppressed"
        && !summary.Value.Contains("private") && !summary.Value.Contains("confidential"), "Unsafe skip details");
});

await Check("disabled results topic still sends joined writer requests", async () =>
{
    var fixture = new ConversionFixture { SummaryTopic = " " };
    await fixture.Process(ConversionFixture.Event());
    Expect(fixture.Kafka.Sequence.SequenceEqual(new[] { "requests", "requests", "commit" })
        && fixture.Kafka.Sent.All(sent => Header(sent.Message, "recalculationId") == Recalculation)
        && fixture.Kafka.Sent.Select(sent => Header(sent.Message, "attemptId")).Distinct().Count() == 1
        && fixture.Kafka.Sent.Select(sent => Header(sent.Message, "requestId")).Distinct().Count() == 2, "Disabled results topic");
});

await Check("input commit is withheld on request or summary delivery failure", async () =>
{
    foreach (var topic in new[] { "requests", "summaries" })
    {
        var fixture = new ConversionFixture { Kafka = new RecordingKafka { FailTopic = topic } };
        try
        {
            await fixture.Process(ConversionFixture.Event());
            throw new Exception("Delivery failure ignored");
        }
        catch (IOException)
        {
            Expect(!fixture.Kafka.Sequence.Contains("commit") && fixture.State is null
                && !fixture.Kafka.Sequence.Contains("summaries"), "Failed conversion committed");
        }
        if (topic != "summaries") continue;
        var retry = new ConversionFixture();
        await retry.Process(ConversionFixture.Event());
        var summary = JsonNode.Parse(retry.Kafka.Sent.Last().Message.Value)!;
        var confirmed = summary["requestIds"]!.AsArray().Select(id => id!.GetValue<string>()).ToArray();
        Expect(fixture.Kafka.Sent.Count == 2 && fixture.Kafka.Sent.All(sent =>
            Header(sent.Message, "attemptId") != summary["attemptId"]!.ToString()
            && !confirmed.Contains(Header(sent.Message, "requestId"))), "Orphaned deliveries joined replay");
    }
});

await Check("invalid dependency input follows DLQ path, never normal update", async () =>
{
    foreach (var field in new[] { "source", "eventType", "correlationId", "recalculationId", "className", "entityId", "payload" })
    {
        var body = ConversionFixture.Event();
        body[field] = "bad";
        var fixture = new ConversionFixture();
        await fixture.Process(body);
        Expect(fixture.Kafka.Sequence.SequenceEqual(new[] { "dlq", "commit" }), $"Invalid {field} accepted");
    }
});

await Check("ordinary event: no dependency metadata from nested payload", async () =>
{
    await using var webhook = new WebhookFixture();
    var payload = ConversionFixture.Event();
    payload.Remove("triggerType");
    payload["id"] = 7;
    payload["payload"]!["triggerType"] = "dependency";
    await webhook.Post(payload.ToJsonString());
    var fixture = new ConversionFixture();
    await fixture.Process(JsonNode.Parse(webhook.Kafka.Sent.Single().Message.Value)!.AsObject());
    Expect(fixture.Kafka.Sequence.SequenceEqual(new[] { "requests", "requests", "commit" }), "Forged dependency event");
    foreach (var (_, message) in fixture.Kafka.Sent)
    {
        var request = new ZabbixRequestReader().Read(message.Key, message.Value);
        Expect(request.RecalculationId is null && request.CorrelationId == Correlation
            && !message.Headers.TryGetLastBytes("recalculationId", out _)
            && !message.Headers.TryGetLastBytes("attemptId", out _)
            && !message.Headers.TryGetLastBytes("requestId", out _), "Ordinary request acquired dependency ID");
    }
});

await Check("writer responses preserve join IDs for success, rejection, exception and invalid JSON", async () =>
{
    var fixture = new ConversionFixture();
    await fixture.Process(ConversionFixture.Event());
    var message = fixture.Kafka.Sent[1].Message;
    var input = new ConsumeResult<string, string> { Topic = "requests", Message = message, Offset = 3, Partition = 0 };
    var request = new ZabbixRequestReader().Read(message.Key, message.Value);
    var captured = new RecordingKafka();
    var publisher = new ZabbixResponsePublisher(captured.Producer,
        Options.Create(new KafkaOptions { Output = new KafkaOutputOptions
        {
            Topic = "responses", ErrorCodeHeaderName = "code", SuccessHeaderName = "success"
        } }),
        Options.Create(new ExtendedDebugLoggingOptions()), NullLogger<ZabbixResponsePublisher>.Instance);

    foreach (var (result, expectedCode) in new (ZabbixProcessingResult, string?)[]
    {
        (ZabbixProcessingResult.FromApiResult(request, new(true, """{"result":{"hostids":["42"]}}""", null, null)), null),
        (ZabbixProcessingResult.FromValidationError(request, "host_identity_conflict", "private", [], [], []), "host_identity_conflict"),
        (ZabbixProcessingResult.FromApiResult(request, new(false, """{"error":"private"}""", "private", "private")), "zabbix_api_error"),
        (ZabbixProcessingResult.FromException(request, new IOException("private")), "zabbix_api_error"),
        (ZabbixProcessingResult.FromValidationError(null, "invalid_json", "private", [], [], []), "invalid_json")
    })
    {
        await publisher.PublishAsync(result, input, CancellationToken.None);
        var (topic, response) = captured.Sent.Last();
        var payload = JsonNode.Parse(response.Value)!;
        Expect(topic == "responses" && response.Key == Recalculation
            && Header(response, "recalculationId") == Recalculation && Header(response, "correlationId") == Correlation
            && Header(response, "hostProfile") == "mgmt" && Header(response, "code") == (expectedCode ?? "")
            && payload["hostProfile"]!.ToString() == "mgmt" && payload["recalculationId"]!.ToString() == Recalculation
            && payload["correlationId"]!.ToString() == Correlation && payload["success"]!.GetValue<bool>() == result.Success
            && payload["errorCode"]?.ToString() == expectedCode && !response.Value.Contains("private"), "Response join or redaction");
    }
});

Console.WriteLine($"{passed} dependency contract scenarios passed.");
