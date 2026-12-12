using CmdbKafka2Zabbix.Conversion;
using Confluent.Kafka;

namespace CmdbKafka2Zabbix.Kafka;

public sealed class DependencyAttempt(string recalculationId)
{
    private readonly List<Guid> requestIds = [];

    public string RecalculationId { get; } = recalculationId;
    public Guid AttemptId { get; } = Guid.NewGuid();
    public IReadOnlyList<Guid> RequestIds => requestIds;

    internal void RecordDelivery(Guid requestId) => requestIds.Add(requestId);
}

public interface IZabbixRequestPublisher
{
    Task<DeliveryResult<string, string>> PublishAsync(
        ZabbixConversionResult result,
        string correlationId,
        DependencyAttempt? attempt,
        CancellationToken cancellationToken);

    Task PublishDependencyResultAsync(
        DependencyAttempt attempt,
        string correlationId,
        IReadOnlyList<ZabbixConversionResult> results,
        CancellationToken cancellationToken);
}
