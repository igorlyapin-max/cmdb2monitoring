namespace CmdbKafka2Zabbix.Rules;

public interface IConversionRulesProvider
{
    Task<(ConversionRulesDocument Rules, string Sha256)> GetSnapshotAsync(CancellationToken cancellationToken);

    Task<ConversionRulesStatusResult> GetStatusAsync(CancellationToken cancellationToken);

    Task<ConversionRulesReloadResult> ReloadAsync(CancellationToken cancellationToken);
}
