using System.Text.Json.Nodes;

await using var webhook = new WebhookFixture();
foreach (var trigger in new[] { null, "direct" })
foreach (var attribute in new[] { "custom", "related", "dependency", "direct", "42", "null" })
{
    var payload = new JsonObject
    {
        ["eventType"] = "update", ["className"] = "Server", ["id"] = 7,
        ["TriggerType"] = attribute is "42" or "null" ? JsonNode.Parse(attribute) : attribute
    };
    if (trigger != null) payload["triggerType"] = trigger;
    var before = webhook.Kafka.Sent.Count;
    await webhook.Post(payload.ToJsonString());
    var (topic, message) = webhook.Kafka.Sent.Last();
    if (webhook.Kafka.Sent.Count != before + 1 || topic != "normal" || message.Key != "7"
        || !JsonNode.DeepEquals(payload, JsonNode.Parse(message.Value)!["payload"]))
        throw new InvalidOperationException($"Direct payload modified or misrouted: {trigger}, {attribute}");
}

await webhook.Post("""{"triggerType":"related","TriggerType":"custom","eventType":"update","className":"Office","id":11}""");
var (relatedTopic, relatedMessage) = webhook.Kafka.Sent.Last();
var related = JsonNode.Parse(relatedMessage.Value)!.AsObject();
if (relatedTopic != "related" || relatedMessage.Key != "Office:11"
    || related["triggerType"]?.ToString() != "related" || related.ContainsKey("TriggerType"))
    throw new InvalidOperationException("Related event misrouted or card data leaked");

var sent = webhook.Kafka.Sent.Count;
await webhook.Post(new JsonObject
{
    ["eventType"] = "update", ["className"] = "Server", ["id"] = 7,
    ["changedFields"] = new JsonArray(Enumerable.Repeat("Name", 4097).Select(s => (JsonNode?)s).ToArray())
}.ToJsonString(), 400);
foreach (var invalid in new[]
{
    """{"TriggerType":"direct","triggerType":"dependency"}""",
    """{"TriggerTYPE":" DEPENDENCY "}""",
    """{"triggerType":"direct","triggerType":"related"}""",
    """{"triggerType":42,"TriggerType":"direct"}""",
    """{"triggerType":"related","TriggerType":"direct"}"""
})
    await webhook.Post(invalid, 400);
if (webhook.Kafka.Sent.Count != sent) throw new InvalidOperationException("Invalid trigger published");

static class TestIds
{
    public const string Correlation = "37bffedb-37a1-4e5a-93f5-bc03f27c86cf";
}
