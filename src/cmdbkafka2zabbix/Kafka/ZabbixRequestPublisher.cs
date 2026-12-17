using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Cmdb2Monitoring.Kafka;
using Cmdb2Monitoring.Logging;
using CmdbKafka2Zabbix.Conversion;
using Confluent.Kafka;
using Microsoft.Extensions.Options;

namespace CmdbKafka2Zabbix.Kafka;

public sealed class ZabbixRequestPublisher(
    IProducer<string, string> producer,
    IOptions<KafkaOptions> options,
    IOptions<ExtendedDebugLoggingOptions> debugLoggingOptions,
    ILogger<ZabbixRequestPublisher> logger) : IZabbixRequestPublisher
{
    public async Task<DeliveryResult<string, string>> PublishAsync(
        ZabbixConversionResult result,
        string correlationId,
        DependencyAttempt? attempt,
        CancellationToken cancellationToken)
    {
        if (!result.ShouldPublish || string.IsNullOrWhiteSpace(result.Value))
        {
            throw new InvalidOperationException("Skipped conversion result cannot be published.");
        }

        var outputOptions = options.Value.Output;
        var key = result.Key ?? result.EntityId ?? result.Host ?? result.EventType;
        var payloadSummary = SafePayloadDiagnostics.DescribeJson(result.Value);
        logger.LogVerbose(
            debugLoggingOptions,
            "Publishing Zabbix request to Kafka topic {Topic}, method {Method}, profile {ProfileName}, payload {PayloadBytes} byte(s), SHA-256 {PayloadSha256}, top-level fields {PayloadFields}",
            outputOptions.Topic,
            result.Method,
            result.ProfileName ?? "<default>",
            payloadSummary.ByteCount,
            payloadSummary.Sha256,
            payloadSummary.FieldNames);
        var payload = EnrichCorrelationMetadata(result.Value, correlationId, attempt?.RecalculationId);
        var headers = BuildHeaders(result, outputOptions, correlationId, attempt?.RecalculationId);
        var requestId = Guid.Empty;
        if (attempt is not null)
        {
            requestId = Guid.NewGuid();
            headers.Add("attemptId", Encoding.UTF8.GetBytes(attempt.AttemptId.ToString("D")));
            headers.Add("requestId", Encoding.UTF8.GetBytes(requestId.ToString("D")));
        }
        var deliveryResult = await producer.ProduceAsync(outputOptions.Topic, new Message<string, string>
        {
            Key = key,
            Value = payload,
            Headers = headers
        }, cancellationToken);
        attempt?.RecordDelivery(requestId);

        logger.LogInformation(
            "Published Zabbix request {Method} to Kafka topic {Topic} partition {Partition} offset {Offset}",
            result.Method,
            deliveryResult.Topic,
            deliveryResult.Partition.Value,
            deliveryResult.Offset.Value);
        logger.LogBasic(
            debugLoggingOptions,
            "Published Zabbix request {Method}, profile {ProfileName} to {Topic}[{Partition}]@{Offset}",
            result.Method,
            result.ProfileName ?? "<default>",
            deliveryResult.Topic,
            deliveryResult.Partition.Value,
            deliveryResult.Offset.Value);

        return deliveryResult;
    }

    public async Task PublishDependencyResultAsync(
        DependencyAttempt attempt,
        string correlationId,
        IReadOnlyList<ZabbixConversionResult> results,
        CancellationToken cancellationToken)
    {
        var topic = options.Value.DependencyResultsTopic.Trim();
        if (topic.Length == 0) return;

        var recalculationId = attempt.RecalculationId;
        var skipped = results.Where(result => !result.ShouldPublish).ToArray();
        if (attempt.RequestIds.Count != results.Count - skipped.Length)
            throw new InvalidOperationException("Dependency request delivery count does not match conversion results.");
        var headers = new Headers { { "recalculationId", Encoding.UTF8.GetBytes(recalculationId) } };
        KafkaCorrelation.Add(headers, correlationId);
        await producer.ProduceAsync(topic, new Message<string, string>
        {
            Key = recalculationId,
            Value = JsonSerializer.Serialize(new
            {
                recalculationId,
                attemptId = attempt.AttemptId,
                requestIds = attempt.RequestIds,
                profiles = results.Where(result => result.ShouldPublish)
                    .Select((result, index) => new { profile = result.ProfileName, requestId = (Guid?)attempt.RequestIds[index], reason = (string?)null })
                    .Concat(skipped.Select(result => new { profile = result.ProfileName, requestId = (Guid?)null, reason = (string?)result.SafeSkipReason }))
                    .ToArray(),
                correlationId,
                published = attempt.RequestIds.Count,
                skipped = skipped.Length,
                reasons = skipped.Select(result => result.SafeSkipReason).Distinct().ToArray()
            }),
            Headers = headers
        }, cancellationToken);
        logger.LogBasic(debugLoggingOptions,
            "Published dependency conversion summary for {RecalculationId} to {Topic}", recalculationId, topic);
    }

    private static Headers BuildHeaders(ZabbixConversionResult result, KafkaOutputOptions options,
        string correlationId, string? recalculationId)
    {
        var headers = new Headers
        {
            { options.MethodHeaderName, Encoding.UTF8.GetBytes(result.Method) },
            { options.EventTypeHeaderName, Encoding.UTF8.GetBytes(result.EventType) },
            { options.EntityIdHeaderName, Encoding.UTF8.GetBytes(result.EntityId ?? string.Empty) }
        };
        KafkaCorrelation.Add(headers, correlationId);
        if (recalculationId is not null)
        {
            headers.Add("recalculationId", Encoding.UTF8.GetBytes(recalculationId));
            headers.Add("hostProfile", Encoding.UTF8.GetBytes(result.ProfileName ?? "default"));
        }

        if (!string.IsNullOrWhiteSpace(options.ProfileHeaderName)
            && (recalculationId is null || options.ProfileHeaderName != "hostProfile"))
        {
            headers.Add(options.ProfileHeaderName, Encoding.UTF8.GetBytes(result.ProfileName ?? string.Empty));
        }

        return headers;
    }

    private static string EnrichCorrelationMetadata(string requestJson, string correlationId, string? recalculationId)
    {
        var root = JsonNode.Parse(requestJson) as JsonObject
            ?? throw new JsonException("Rendered Zabbix request must be a JSON object.");
        if (root["cmdb2monitoring"] is not JsonObject metadata)
        {
            metadata = new JsonObject();
            root["cmdb2monitoring"] = metadata;
        }

        metadata["correlationId"] = KafkaCorrelation.Ensure(correlationId);
        if (recalculationId is null)
            metadata.Remove("recalculationId");
        else
            metadata["recalculationId"] = recalculationId;
        return root.ToJsonString();
    }
}
