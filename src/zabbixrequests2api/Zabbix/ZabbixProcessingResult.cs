using System.Text.Json;

namespace ZabbixRequests2Api.Zabbix;

public sealed record ZabbixProcessingResult(
    bool Success,
    string? EntityId,
    string Method,
    string? RequestId,
    string? Host,
    string? HostProfileName,
    string? SourceClass,
    string? SourceCardId,
    string? SourceCode,
    bool IsMainProfile,
    string? RulesVersion,
    string? SchemaVersion,
    string? ZabbixHostId,
    string? ErrorCode,
    string? ErrorMessage,
    string[] MissingHostGroups,
    string[] MissingTemplates,
    string[] MissingTemplateGroups,
    bool ZabbixRequestSent,
    string? ZabbixResponseJson,
    DateTimeOffset ProcessedAt)
{
    public LifecycleIntent? Lifecycle { get; init; }
    public string? LifecycleOutcome { get; init; }

    public string? CorrelationId { get; init; }

    public string? RecalculationId { get; init; }

    internal string? PublicErrorCode => RecalculationId is null ? ErrorCode : DiagnosticErrorCode;

    internal string? DiagnosticErrorCode => Success ? null : SafeErrorCode(ErrorCode);

    // Never forward arbitrary JSON-RPC error text as a join status or Kafka header.
    private static string SafeErrorCode(string? code) => code switch
    {
        "lifecycle_uncertain" or "lifecycle_stale" or "lifecycle_unavailable" or "lifecycle_manual_disabled" or "invalid_json" or "invalid_jsonrpc_payload" or "missing_jsonrpc_version" or "missing_method" or
        "missing_request_id" or "unsupported_method" or "missing_params" or "missing_host" or
        "missing_interfaces" or "missing_host_group" or "missing_template" or "missing_hostid" or
        "invalid_hostid" or "missing_host_filter" or "invalid_tags" or "invalid_tag" or "invalid_host_status" or
        "invalid_macros" or "invalid_macro" or "invalid_inventory" or "invalid_tls_connect" or
        "invalid_tls_accept" or "invalid_tls_psk" or "invalid_host_group" or "auto_expand_disabled" or
        "missing_template_group" or "template_conflict" or "missing_update_payload" or "missing_create_payload" or
        "missing_host_identity" or "invalid_host_identity" or "reserved_host_tag" or "host_identity_ambiguous" or
        "host_not_found" or "host_binding_not_found" or "invalid_host_name" or "event_route_mismatch" or
        "host_identity_conflict" or "host_name_conflict" or "host_lookup_failed" or
        "invalid_host_lookup" or "invalid_host_response" or "protected_aggregate_host" or "zabbix_api_endpoint_not_configured" or
        "zabbix_http_error" or "-32700" or "-32600" or "-32601" or "-32602" or "-32603" => code,
        _ => "zabbix_api_error"
    };

    public bool IsCreateReplay { get; private init; }

    internal static ZabbixProcessingResult FromCreateReplay(ZabbixRequestDocument request, string hostId, string host)
    {
        return FromApiResult(request, new ZabbixApiCallResult(true, null, null, null)) with
        {
            Host = host,
            ZabbixHostId = hostId,
            ZabbixRequestSent = false,
            IsCreateReplay = true
        };
    }

    public static ZabbixProcessingResult FromValidationError(
        ZabbixRequestDocument? request,
        string errorCode,
        string errorMessage,
        string[] missingHostGroups,
        string[] missingTemplates,
        string[] missingTemplateGroups)
    {
        return new ZabbixProcessingResult(
            Success: false,
            EntityId: request?.EntityId,
            Method: request?.Method ?? "unknown",
            RequestId: request?.RequestId,
            Host: request?.Host,
            HostProfileName: request?.HostProfileName,
            SourceClass: request?.SourceClass,
            SourceCardId: request?.SourceCardId ?? request?.EntityId,
            SourceCode: request?.SourceCode,
            IsMainProfile: request?.IsMainProfile ?? true,
            RulesVersion: request?.RulesVersion,
            SchemaVersion: request?.SchemaVersion,
            ZabbixHostId: null,
            ErrorCode: errorCode,
            ErrorMessage: errorMessage,
            MissingHostGroups: missingHostGroups,
            MissingTemplates: missingTemplates,
            MissingTemplateGroups: missingTemplateGroups,
            ZabbixRequestSent: false,
            ZabbixResponseJson: null,
            ProcessedAt: DateTimeOffset.UtcNow)
        {
            Lifecycle = request?.Lifecycle,
            CorrelationId = request?.CorrelationId,
            RecalculationId = request?.RecalculationId
        };
    }

    public static ZabbixProcessingResult FromApiResult(ZabbixRequestDocument request, ZabbixApiCallResult apiResult)
    {
        return new ZabbixProcessingResult(
            Success: apiResult.Success,
            EntityId: request.EntityId,
            Method: request.Method,
            RequestId: request.RequestId,
            Host: request.Host,
            HostProfileName: request.HostProfileName,
            SourceClass: request.SourceClass,
            SourceCardId: request.SourceCardId ?? request.EntityId,
            SourceCode: request.SourceCode,
            IsMainProfile: request.IsMainProfile,
            RulesVersion: request.RulesVersion,
            SchemaVersion: request.SchemaVersion,
            ZabbixHostId: apiResult.ErrorCode == "invalid_host_response" ? null
                : ReadZabbixHostId(apiResult.ResponseJson) ?? ReadRequestHostId(request),
            ErrorCode: apiResult.ErrorCode,
            ErrorMessage: apiResult.ErrorMessage,
            MissingHostGroups: [],
            MissingTemplates: [],
            MissingTemplateGroups: [],
            ZabbixRequestSent: true,
            ZabbixResponseJson: apiResult.ResponseJson,
            ProcessedAt: DateTimeOffset.UtcNow)
        {
            CorrelationId = request.CorrelationId,
            RecalculationId = request.RecalculationId
        };
    }

    public static ZabbixProcessingResult FromException(ZabbixRequestDocument? request, Exception exception)
    {
        return new ZabbixProcessingResult(
            Success: false,
            EntityId: request?.EntityId,
            Method: request?.Method ?? "unknown",
            RequestId: request?.RequestId,
            Host: request?.Host,
            HostProfileName: request?.HostProfileName,
            SourceClass: request?.SourceClass,
            SourceCardId: request?.SourceCardId ?? request?.EntityId,
            SourceCode: request?.SourceCode,
            IsMainProfile: request?.IsMainProfile ?? true,
            RulesVersion: request?.RulesVersion,
            SchemaVersion: request?.SchemaVersion,
            ZabbixHostId: null,
            ErrorCode: "zabbix_api_error",
            ErrorMessage: exception.Message,
            MissingHostGroups: [],
            MissingTemplates: [],
            MissingTemplateGroups: [],
            ZabbixRequestSent: false,
            ZabbixResponseJson: null,
            ProcessedAt: DateTimeOffset.UtcNow)
        {
            Lifecycle = request?.Lifecycle,
            CorrelationId = request?.CorrelationId,
            RecalculationId = request?.RecalculationId
        };
    }

    private static string? ReadZabbixHostId(string? responseJson)
    {
        if (string.IsNullOrWhiteSpace(responseJson))
        {
            return null;
        }

        using var document = JsonDocument.Parse(responseJson);
        if (!document.RootElement.TryGetProperty("result", out var result)
            || result.ValueKind != JsonValueKind.Object
            || !result.TryGetProperty("hostids", out var hostIds)
            || hostIds.ValueKind != JsonValueKind.Array
            || hostIds.GetArrayLength() == 0)
        {
            return null;
        }

        return ReadScalar(hostIds[0]);
    }

    private static string? ReadRequestHostId(ZabbixRequestDocument request)
    {
        return request.Params.ValueKind == JsonValueKind.Object
            && request.Params.TryGetProperty("hostid", out var hostId)
                ? ReadScalar(hostId)
                : null;
    }

    private static string? ReadScalar(JsonElement value)
    {
        return value.ValueKind switch
        {
            JsonValueKind.String => value.GetString(),
            JsonValueKind.Number => value.GetRawText(),
            _ => null
        };
    }
}
