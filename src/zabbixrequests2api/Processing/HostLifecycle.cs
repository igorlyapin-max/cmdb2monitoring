using System.Text.Json;
using System.Text.Json.Nodes;
using ZabbixRequests2Api.Zabbix;

namespace ZabbixRequests2Api.Processing;

public sealed partial class KafkaZabbixRequestWorker
{
    private const string DisabledTag = "cmdb2monitoring.disabled";

    private static bool IsDisabledTag(JsonElement item) =>
        string.Equals(ReadString(item, "tag")?.Trim(), DisabledTag, StringComparison.OrdinalIgnoreCase);

    private static bool CanRecover(ZabbixHostLookupInfo target) =>
        target.Tags.Count(IsIdentityTag) == 1 && target.Tags.Where(IsDisabledTag).ToArray() is [var marker]
        && ReadString(marker, "tag") == DisabledTag
        && ReadString(marker, "value") is "entity_deleted" or "profile_condition_failed" or "no_template_rule_matched";

    private static bool ValidIntent(ZabbixRequestDocument request, LifecycleIntent intent, string? eventType) =>
        request.Method == "host.get" && request.FallbackForMethod is null && !request.CreateOnUpdateWhenMissing
        && request.Root.TryGetProperty("jsonrpc", out var version) && version.ValueKind == JsonValueKind.String && version.ValueEquals("2.0")
        && ValidIdentityFilter(request)
        && intent.OperationId is { Length: 64 } && intent.OperationId.All(char.IsAsciiHexDigitLower)
        && intent.OperationId == request.RequestId && intent.Revision is { Length: 64 } && intent.Revision.All(char.IsAsciiHexDigitLower)
        && !string.IsNullOrWhiteSpace(request.SourceClass) && !string.IsNullOrWhiteSpace(request.SourceCardId)
        && !string.IsNullOrWhiteSpace(request.HostProfileName) && intent.Action is "disable" or "delete"
        && (intent.Approval is null || intent.Action == "delete" && intent.Approval == request.RecalculationId
            && Guid.TryParse(intent.Approval, out _))
        && (intent.Reason == "entity_deleted" ? intent.Approval is null && eventType?.ToLowerInvariant() == "delete"
            : intent.Reason is "profile_condition_failed" or "no_template_rule_matched" && eventType?.ToLowerInvariant() == "update");

    // Only the converter's exact read filter may carry the writer-owned tag.
    private static bool ValidIdentityFilter(ZabbixRequestDocument request)
    {
        var p = request.Params;
        if (p.ValueKind != JsonValueKind.Object || p.EnumerateObject().Count() != 2
            || !p.TryGetProperty("limit", out var limit) || limit.ValueKind != JsonValueKind.Number
            || !limit.TryGetInt32(out var max) || max != 2
            || !p.TryGetProperty("tags", out var tags) || tags.ValueKind != JsonValueKind.Array
            || tags.GetArrayLength() != 1 || tags[0].ValueKind != JsonValueKind.Object) return false;
        var tag = tags[0];
        return tag.EnumerateObject().Count() == 3 && ReadString(tag, "tag") == IdentityTag
            && ReadString(tag, "value") == request.Identity && tag.TryGetProperty("operator", out var op)
            && op.ValueKind == JsonValueKind.Number && op.TryGetInt32(out var code) && code == 1;
    }

    private async Task<ZabbixProcessingResult> ProcessLifecycleAsync(ZabbixRequestDocument request,
        LifecycleIntent intent, CancellationToken ct)
    {
        if (ValidateIdentityPayload(request, true, lookupOnly: true) is { } invalid) return invalid;
        var (hosts, error) = await ResolveTargetsAsync(request, true, false, ct);
        if (error is not null) return error;
        ZabbixProcessingResult NoChange(string reason) =>
            ZabbixProcessingResult.FromApiResult(request, new ZabbixApiCallResult(true, null, null, null))
                with { ZabbixRequestSent = false, LifecycleOutcome = reason, ZabbixHostId = hosts.FirstOrDefault()?.HostId };
        if (hosts.Length == 0 && string.IsNullOrWhiteSpace(intent.BoundId) && intent.Approval is null)
            return NoChange("unbound");
        if (hosts.Length != 1 || !string.IsNullOrWhiteSpace(intent.BoundId) && intent.BoundId != hosts[0].HostId)
            return Reject(request, "host_identity_conflict", "Verify the host binding and identity tag manually.");
        var target = hosts[0];
        if (intent.Action == "disable")
        {
            if (target.Status == "1") return NoChange(CanRecover(target) ? "already_disabled" : "manual_disabled");
            if (target.Status != "0") return Reject(request, "invalid_host_status", "Cannot verify host status.");
            var tags = JsonSerializer.SerializeToNode(target.Tags.Where(tag => !IsDisabledTag(tag)))!.AsArray();
            tags.Add(new JsonObject { ["tag"] = DisabledTag, ["value"] = intent.Reason });
            var json = JsonNode.Parse(request.RawJson)!;
            json["method"] = "host.update";
            json["params"] = new JsonObject { ["hostid"] = target.HostId, ["status"] = 1, ["tags"] = tags };
            var disable = requestReader.Read(request.EntityId, json.ToJsonString(), target.Host);
            var result = await ExecuteValidatedAsync(disable, ct);
            if (result.Success) metrics.Increment("lifecycle_disabled");
            return result with { LifecycleOutcome = result.Success ? "disabled" : null };
        }

        var needsApproval = intent.Reason != "entity_deleted";
        if (needsApproval)
        {
            var command = intent.Approval is null ? "propose" : "claim";
            var state = approvals is null ? "unavailable" : await approvals.SendAsync(command, request, target.HostId, target.Host, ct);
            if (state != "ok") return Reject(request, "lifecycle_" + state, "Deletion was not authorized.");
            if (intent.Approval is null) return NoChange("pending");
        }

        var delete = requestReader.Read(request.EntityId, BuildHostDeleteRequestJson(request, target.HostId), target.Host);
        ZabbixProcessingResult deleted;
        try
        {
            deleted = await ExecuteValidatedAsync(delete, ct);
        }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            // A lost reply does not mean that host.delete failed. Do not retry the mutation.
            logger.LogError("Deletion result unknown for {OperationId}: {ExceptionType}", intent.OperationId, ex.GetType().Name);
            deleted = ZabbixProcessingResult.FromException(delete, ex);
        }
        if (!deleted.Success && deleted.ErrorCode is "zabbix_api_error" or "zabbix_http_error" or "invalid_host_response")
            return deleted with { Host = target.Host, ZabbixHostId = target.HostId, LifecycleOutcome = "uncertain",
                ErrorCode = "lifecycle_uncertain", ErrorMessage = "Verify the deletion result manually." };
        if (deleted.Success) metrics.Increment("lifecycle_deleted");
        if (needsApproval && await approvals!.SendAsync(deleted.Success ? "done" : "failed", request, target.HostId, target.Host, ct) != "ok")
            logger.LogError("Lifecycle confirmation result unavailable for {OperationId}", intent.OperationId);
        return deleted with { Host = target.Host, ZabbixHostId = deleted.Success ? target.HostId : null,
            LifecycleOutcome = deleted.Success ? "deleted" : null };
    }
}
