using System.Text.Json;
using CmdbKafka2Zabbix.Rules;

namespace CmdbKafka2Zabbix.Conversion;

public sealed class CmdbEventReader
{
    public CmdbSourceEvent Read(string messageValue, ConversionRulesDocument rules)
    {
        using var document = JsonDocument.Parse(messageValue, new JsonDocumentOptions { AllowDuplicateProperties = false });
        var root = document.RootElement;
        if (root.ValueKind != JsonValueKind.Object)
            throw new JsonException("Expected a CMDB event object.");
        var payload = root.TryGetProperty("payload", out var payloadElement)
            ? payloadElement
            : root;

        var eventType = ReadString(root, "eventType") ?? ReadString(payload, "eventType") ?? "unknown";
        var entityType = ReadString(root, "entityType");
        var entityId = ReadString(root, "entityId");
        var source = ReadString(root, "source") ?? "cmdbuild";
        var receivedAt = ReadDateTimeOffset(root, "receivedAt");
        var emptyFields = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var sourceFields = ReadConfiguredFields(payload, rules, emptyFields);
        var correlationId = ReadString(root, "correlationId");
        string? recalculationId = null;

        // Only the outer Kafka envelope is authoritative. Card fields are never control metadata.
        var trigger = ReadString(root, "triggerType");
        var revision = trigger == "manual" ? ReadString(root, "rulesRevision") : null;
        if (trigger == "manual" && (receivedAt is null || entityType is null ||
            revision is not { Length: 64 } || !revision.All(char.IsAsciiHexDigitLower)))
            throw new JsonException("Invalid manual recalculation envelope.");
        if (trigger is "dependency" or "manual")
        {
            recalculationId = ReadString(root, "recalculationId");
            var className = ReadString(root, "className");
            if (ReadString(root, "source") != "cmdbuild" || ReadString(root, "eventType") != "update"
                || !IsUuid(recalculationId) || !IsUuid(correlationId)
                || string.IsNullOrWhiteSpace(className) || className.Length > 128 || className.Any(char.IsControl)
                || entityId is not { Length: > 0 and <= 20 } || !entityId.All(char.IsAsciiDigit)
                || payloadElement.ValueKind != JsonValueKind.Object
                || ReadString(payload, "id") != entityId || ReadString(payload, "className") != className)
                throw new JsonException("Invalid dependency recalculation envelope.");

            entityType = className;
            sourceFields["entityId"] = entityId;
            sourceFields["className"] = className;
        }
        else if (trigger is not (null or "direct"))
        {
            throw new JsonException("Unsupported CMDB event trigger.");
        }

        var configuredEntityId = ReadConfiguredField(sourceFields, "entityId");
        var configuredCode = ReadConfiguredField(sourceFields, "code");
        var configuredClassName = ReadConfiguredField(sourceFields, "className");
        var configuredIpAddress = ReadConfiguredField(sourceFields, "ipAddress");
        var configuredDnsName = ReadConfiguredField(sourceFields, "dnsName");
        var configuredZabbixHostId = ReadConfiguredField(sourceFields, "zabbixHostId");
        var configuredDescription = ReadConfiguredField(sourceFields, "description");
        var configuredOperatingSystem = ReadConfiguredField(sourceFields, "os");
        var configuredZabbixTag = ReadConfiguredField(sourceFields, "zabbixTag");

        return new CmdbSourceEvent(
            Source: source,
            EventType: eventType,
            EntityType: entityType ?? configuredClassName,
            EntityId: configuredEntityId ?? entityId,
            Code: configuredCode,
            ClassName: configuredClassName ?? entityType,
            IpAddress: configuredIpAddress,
            DnsName: configuredDnsName,
            ZabbixHostId: configuredZabbixHostId,
            Description: configuredDescription,
            OperatingSystem: configuredOperatingSystem,
            ZabbixTag: configuredZabbixTag,
            SourceFields: sourceFields,
            ReceivedAt: receivedAt,
            Payload: payload.Clone())
        {
            CorrelationId = correlationId,
            RecalculationId = recalculationId,
            EmptyFields = emptyFields,
            ApprovalProfile = trigger == "manual" ? ReadString(root, "approvalProfile") : null,
            RulesRevision = revision
        };
    }

    private static bool IsUuid(string? value) =>
        value is { Length: 32 or 36 } && (Guid.TryParseExact(value, "D", out var id)
            || Guid.TryParseExact(value, "N", out id)) && id != Guid.Empty;

    private static Dictionary<string, string> ReadConfiguredFields(JsonElement payload, ConversionRulesDocument rules, HashSet<string> emptyFields)
    {
        var values = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (fieldName, fieldRule) in rules.Source.Fields)
        {
            var value = fieldRule.PayloadAliases(fieldName)
                .Select(sourceName => ReadString(payload, sourceName))
                .FirstOrDefault(value => !string.IsNullOrWhiteSpace(value));
            if (!string.IsNullOrWhiteSpace(value))
            {
                values[fieldName] = value;
            }
            else if (payload.ValueKind == JsonValueKind.Object && fieldRule.PayloadAliases(fieldName)
                .Any(alias => payload.EnumerateObject().Any(p => string.Equals(p.Name, alias, StringComparison.OrdinalIgnoreCase)
                    && (p.Value.ValueKind == JsonValueKind.Null || p.Value.ValueKind == JsonValueKind.String && string.IsNullOrWhiteSpace(p.Value.GetString())))))
            {
                emptyFields.Add(fieldName);
            }
        }

        return values;
    }

    private static string? ReadConfiguredField(IReadOnlyDictionary<string, string> sourceFields, string fieldName)
    {
        return sourceFields.TryGetValue(fieldName, out var value) ? value : null;
    }

    private static string? ReadString(JsonElement element, string propertyName)
    {
        if (element.ValueKind != JsonValueKind.Object)
        {
            return null;
        }

        if (!element.TryGetProperty(propertyName, out var value))
        {
            // TriggerType is CMDBuild card data, never the triggerType routing field.
            if (propertyName == "TriggerType") return null;
            foreach (var property in element.EnumerateObject())
            {
                if (property.NameEquals("TriggerType")) continue;
                if (string.Equals(property.Name, propertyName, StringComparison.OrdinalIgnoreCase))
                {
                    value = property.Value;
                    break;
                }
            }
        }

        if (value.ValueKind == JsonValueKind.Undefined)
        {
            return null;
        }

        return value.ValueKind switch
        {
            JsonValueKind.String => value.GetString(),
            JsonValueKind.Number => value.GetRawText(),
            JsonValueKind.True => bool.TrueString,
            JsonValueKind.False => bool.FalseString,
            _ => null
        };
    }

    private static DateTimeOffset? ReadDateTimeOffset(JsonElement element, string propertyName)
    {
        var value = ReadString(element, propertyName);
        return DateTimeOffset.TryParse(value, out var result) ? result : null;
    }
}
