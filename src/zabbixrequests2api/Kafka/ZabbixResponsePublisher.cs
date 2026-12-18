using System.Text;
using System.Text.Json.Nodes;
using Cmdb2Monitoring.Kafka;
using Cmdb2Monitoring.Logging;
using Confluent.Kafka;
using Microsoft.Extensions.Options;
using ZabbixRequests2Api.Zabbix;

namespace ZabbixRequests2Api.Kafka;

public sealed class ZabbixResponsePublisher(
    IProducer<string, string> producer,
    IOptions<KafkaOptions> options,
    IOptions<ExtendedDebugLoggingOptions> debugLoggingOptions,
    ILogger<ZabbixResponsePublisher> logger) : IZabbixResponsePublisher
{
    public async Task<DeliveryResult<string, string>> PublishAsync(
        ZabbixProcessingResult result,
        ConsumeResult<string, string> input,
        CancellationToken cancellationToken)
    {
        var outputOptions = options.Value.Output;
        result = ForPublication(result, input.Message.Headers);
        var payload = BuildPayload(result, input);
        var message = new Message<string, string>
        {
            Key = result.RecalculationId ?? result.EntityId ?? result.Host ?? result.Method,
            Value = payload,
            Headers = BuildHeaders(result, outputOptions, input)
        };
        logger.LogVerbose(
            debugLoggingOptions,
            "Publishing Zabbix response to Kafka topic {Topic}, payload {PayloadBytes} byte(s)",
            outputOptions.Topic,
            Encoding.UTF8.GetByteCount(payload));

        var deliveryResult = await producer.ProduceAsync(outputOptions.Topic, message, cancellationToken);
        logger.LogInformation(
            "Published Zabbix API response, success {Success} to Kafka topic {Topic} partition {Partition} offset {Offset}",
            result.Success,
            deliveryResult.Topic,
            deliveryResult.Partition.Value,
            deliveryResult.Offset.Value);
        logger.LogBasic(
            debugLoggingOptions,
            "Published Zabbix response, success {Success} to {Topic}[{Partition}]@{Offset}",
            result.Success,
            deliveryResult.Topic,
            deliveryResult.Partition.Value,
            deliveryResult.Offset.Value);

        return deliveryResult;
    }

    private static ZabbixProcessingResult ForPublication(ZabbixProcessingResult result, Headers? headers)
    {
        // A malformed request may still have the converter's join headers.
        var id = result.RecalculationId ?? ReadHeader(headers, "recalculationId");
        if (!IsUuid(id))
            return result.RecalculationId is null ? result : result with { RecalculationId = null };

        return result with
        {
            RecalculationId = id,
            CorrelationId = result.CorrelationId ?? KafkaCorrelation.Read(headers),
            HostProfileName = result.HostProfileName ?? ReadHeader(headers, "hostProfile"),
            ErrorMessage = null,
            ZabbixResponseJson = null
        };
    }

    private static bool IsUuid(string? value) =>
        value is { Length: 36 or 32 }
        && Guid.TryParseExact(value, value.Length == 36 ? "D" : "N", out var parsed)
        && parsed != Guid.Empty;

    private static string? ReadHeader(Headers? headers, string key) =>
        headers is not null && headers.TryGetLastBytes(key, out var bytes) && bytes is not null
            ? Encoding.UTF8.GetString(bytes) : null;

    private static string BuildPayload(ZabbixProcessingResult result, ConsumeResult<string, string> input)
    {
        var payload = new JsonObject
        {
            ["source"] = "zabbixrequests2api",
            ["correlationId"] = result.CorrelationId ?? KafkaCorrelation.Read(input.Message.Headers),
            ["success"] = result.Success,
            ["method"] = result.Method,
            ["lifecycleAction"] = result.Lifecycle?.Action,
            ["lifecycleReason"] = result.Lifecycle?.Reason,
            ["lifecycleOutcome"] = result.LifecycleOutcome,
            ["operationId"] = result.Lifecycle?.OperationId,
            ["rulesRevision"] = result.Lifecycle?.Revision,
            ["entityId"] = result.EntityId,
            ["requestId"] = result.RequestId,
            ["host"] = result.Host,
            ["hostProfile"] = result.HostProfileName,
            ["sourceClass"] = result.SourceClass,
            ["sourceCardId"] = result.SourceCardId,
            ["sourceCode"] = result.SourceCode,
            ["isMainProfile"] = result.IsMainProfile,
            ["zabbixHostId"] = result.ZabbixHostId,
            ["rulesVersion"] = result.RulesVersion,
            ["schemaVersion"] = result.SchemaVersion,
            ["errorCode"] = result.PublicErrorCode,
            ["errorMessage"] = result.ErrorMessage,
            ["zabbixRequestSent"] = result.ZabbixRequestSent,
            ["processedAt"] = result.ProcessedAt,
            ["input"] = new JsonObject
            {
                ["topic"] = input.Topic,
                ["partition"] = input.Partition.Value,
                ["offset"] = input.Offset.Value,
                ["key"] = input.Message.Key
            },
            ["missing"] = new JsonObject
            {
                ["hostGroups"] = ToJsonArray(result.MissingHostGroups),
                ["templates"] = ToJsonArray(result.MissingTemplates),
                ["templateGroups"] = ToJsonArray(result.MissingTemplateGroups)
            }
        };

        if (result.RecalculationId is not null)
        {
            payload["recalculationId"] = result.RecalculationId;
            // The dependency join uses the converter's pair, never the JSON-RPC id.
            var attemptId = ReadHeader(input.Message.Headers, "attemptId");
            var requestId = ReadHeader(input.Message.Headers, "requestId");
            var validPair = IsUuid(attemptId) && IsUuid(requestId);
            payload["attemptId"] = validPair ? attemptId : null;
            payload["requestId"] = validPair ? requestId : null;
        }

        if (!string.IsNullOrWhiteSpace(result.ZabbixResponseJson))
        {
            payload["zabbixResponse"] = JsonNode.Parse(result.ZabbixResponseJson);
        }

        return payload.ToJsonString();
    }

    private static Headers BuildHeaders(
        ZabbixProcessingResult result,
        KafkaOutputOptions options,
        ConsumeResult<string, string> input)
    {
        var headers = new Headers();
        AddHeader(headers, options.SuccessHeaderName, result.Success ? "true" : "false");
        AddHeader(headers, options.MethodHeaderName, result.Method);
        AddHeader(headers, options.ErrorCodeHeaderName, result.PublicErrorCode ?? string.Empty);
        KafkaCorrelation.Add(headers, result.CorrelationId ?? KafkaCorrelation.Read(input.Message.Headers));
        if (result.RecalculationId is not null)
        {
            AddHeader(headers, "recalculationId", result.RecalculationId);
            AddHeader(headers, "hostProfile", result.HostProfileName ?? string.Empty);
        }
        return headers;
    }

    private static void AddHeader(Headers headers, string name, string value)
    {
        if (string.IsNullOrWhiteSpace(name))
        {
            return;
        }

        headers.Add(name, Encoding.UTF8.GetBytes(value));
    }

    private static JsonArray ToJsonArray(IEnumerable<string> values)
    {
        var array = new JsonArray();
        foreach (var value in values)
        {
            array.Add(value);
        }

        return array;
    }
}
