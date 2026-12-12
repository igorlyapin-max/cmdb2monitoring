using System.Text;
using System.Text.Json;
using Cmdb2Monitoring.Kafka;
using Cmdb2Monitoring.Logging;
using CmdbWebhooks2Kafka.Models;
using Confluent.Kafka;
using Microsoft.Extensions.Options;

namespace CmdbWebhooks2Kafka.Kafka;

public sealed class KafkaEventPublisher(
    IProducer<string, string> producer,
    IOptions<KafkaOptions> options,
    IOptions<ExtendedDebugLoggingOptions> debugLoggingOptions,
    ILogger<KafkaEventPublisher> logger) : IKafkaEventPublisher
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    public async Task PublishAsync(CmdbWebhookEnvelope envelope, CancellationToken cancellationToken)
    {
        var topic = options.Value.TopicFor(envelope.IsRelated);
        if (string.IsNullOrWhiteSpace(topic) && envelope.IsRelated) return;
        var key = envelope.IsRelated ? $"{envelope.EntityType}:{envelope.EntityId}" : envelope.EntityId ?? envelope.EventType;
        var value = envelope.IsRelated ? envelope.Payload.GetRawText() : JsonSerializer.Serialize(envelope, JsonOptions);
        logger.LogVerbose(
            debugLoggingOptions,
            "Publishing CMDBuild event to Kafka topic {Topic}, key {KafkaKey}, payload {PayloadBytes} byte(s)",
            topic,
            key,
            Encoding.UTF8.GetByteCount(value));

        var result = await producer.ProduceAsync(topic, new Message<string, string>
        {
            Key = key,
            Value = value,
            Headers = new Headers
            {
                { options.Value.SourceHeaderName, Encoding.UTF8.GetBytes(envelope.Source) },
                { options.Value.EventTypeHeaderName, Encoding.UTF8.GetBytes(envelope.EventType) },
                { KafkaCorrelation.HeaderName, Encoding.UTF8.GetBytes(envelope.CorrelationId) }
            }
        }, cancellationToken);

        logger.LogInformation(
            "Published CMDBuild webhook to Kafka topic {Topic} partition {Partition} offset {Offset}",
            result.Topic,
            result.Partition.Value,
            result.Offset.Value);
        logger.LogBasic(
            debugLoggingOptions,
            "Published CMDBuild webhook event {EventType} for entity {EntityId} to {Topic}[{Partition}]@{Offset}",
            envelope.EventType,
            envelope.EntityId ?? "<unknown>",
            result.Topic,
            result.Partition.Value,
            result.Offset.Value);
    }
}
