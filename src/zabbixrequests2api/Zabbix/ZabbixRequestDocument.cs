using System.Text.Json;

namespace ZabbixRequests2Api.Zabbix;

public sealed record LifecycleIntent(string Action, string Reason, string OperationId, string Revision,
    string? BoundId = null, string? Approval = null);

public sealed class ZabbixRequestDocument
{
    public string RawJson { get; init; } = string.Empty;

    public string ZabbixJson { get; init; } = string.Empty;

    public JsonElement Root { get; init; }

    public JsonElement Params { get; init; }

    public JsonElement Id { get; init; }

    public string Method { get; init; } = string.Empty;

    public string? RequestId { get; init; }

    public string? CorrelationId { get; set; }

    public string? RecalculationId { get; init; }

    public string? EntityId { get; init; }

    public string? Host { get; init; }

    public string? HostProfileName { get; init; }

    public string? SourceClass { get; init; }

    public string? SourceCardId { get; init; }

    public string? SourceCode { get; init; }

    public bool IsMainProfile { get; init; }

    public bool ConfiguredHostNaming { get; init; }

    public LifecycleIntent? Lifecycle { get; init; }

    public string? Identity { get; init; }

    public string? RulesVersion { get; init; }

    public string? SchemaVersion { get; init; }

    public string? FallbackForMethod { get; init; }

    internal bool IsUpdateFallback => Method.Equals("host.get", StringComparison.OrdinalIgnoreCase)
        && string.Equals(FallbackForMethod, "host.update", StringComparison.OrdinalIgnoreCase);

    internal bool IsDeleteFallback => Method.Equals("host.get", StringComparison.OrdinalIgnoreCase)
        && string.Equals(FallbackForMethod, "host.delete", StringComparison.OrdinalIgnoreCase);

    public bool CreateOnUpdateWhenMissing { get; init; }

    public JsonElement FallbackUpdateParams { get; init; }

    public JsonElement FallbackCreateParams { get; init; }
}
