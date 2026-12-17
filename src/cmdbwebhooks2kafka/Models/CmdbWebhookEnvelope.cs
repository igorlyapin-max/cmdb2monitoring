using System.Text.Json;
using System.Text.Json.Serialization;
using CmdbWebhooks2Kafka.Configuration;

namespace CmdbWebhooks2Kafka.Models;

public sealed record CmdbWebhookEnvelope(
    string Source,
    string EventType,
    string? EntityType,
    string? EntityId,
    string CorrelationId,
    DateTimeOffset ReceivedAt,
    JsonElement Payload)
{
    [JsonIgnore]
    public bool IsRelated { get; private init; }

    public static CmdbWebhookEnvelope FromPayload(
        JsonElement payload,
        CmdbWebhookOptions options,
        string correlationId)
    {
        if (payload.ValueKind == JsonValueKind.Object)
        {
            if (payload.TryGetProperty("changedFields", out var changedFields)
                && changedFields.ValueKind == JsonValueKind.Array && changedFields.GetArrayLength() > 4096)
                throw new JsonException("Too many changed fields.");

            // CMDBuild's TriggerType is card data, including when a direct event carries both keys.
            var triggers = payload.EnumerateObject()
                .Where(p => !p.NameEquals("TriggerType") && p.Name.Equals("triggerType", StringComparison.OrdinalIgnoreCase))
                .ToArray();
            if (triggers.Length > 0)
            {
                if (triggers.Length != 1 || triggers[0].Value.ValueKind != JsonValueKind.String)
                    throw new JsonException("Invalid webhook trigger.");
                var trigger = triggers[0].Value.GetString()?.Trim().ToLowerInvariant();
                if (trigger == "related") return Related(payload, options.Source, correlationId);
                // Only the internal dependency producer may request a recalculation.
                if (trigger != "direct") throw new JsonException("Unsupported webhook trigger.");
            }
        }

        return new CmdbWebhookEnvelope(
            Source: options.Source,
            EventType: ReadString(payload, options.EventTypeFields, options.SearchContainers) ?? options.UnknownEventType,
            EntityType: ReadString(payload, options.EntityTypeFields, options.SearchContainers),
            EntityId: ReadString(payload, options.EntityIdFields, options.SearchContainers),
            CorrelationId: correlationId,
            ReceivedAt: DateTimeOffset.UtcNow,
            Payload: payload.Clone());
    }

    public string? SkipReason(CmdbWebhookOptions options)
    {
        if (!string.IsNullOrWhiteSpace(options.BindingClassName)
            && string.Equals(EntityType, options.BindingClassName.Trim(), StringComparison.OrdinalIgnoreCase))
            return "binding_class";

        // A sparse card is not evidence of which fields changed.
        if (IsRelated || !EventType.Equals("update", StringComparison.OrdinalIgnoreCase)
            || Payload.ValueKind != JsonValueKind.Object
            || !Payload.TryGetProperty("changedFields", out var fields)
            || fields.ValueKind != JsonValueKind.Array || fields.GetArrayLength() == 0
            || Payload.EnumerateObject().Count(p => p.Name.Equals("changedFields", StringComparison.OrdinalIgnoreCase)) != 1)
            return null;

        var technical = options.TechnicalFields.Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries)
            .ToHashSet(StringComparer.Ordinal);
        return fields.EnumerateArray().All(field => field.ValueKind == JsonValueKind.String && technical.Contains(field.GetString()!))
            ? "technical_fields_only" : null;
    }

    private static CmdbWebhookEnvelope Related(JsonElement body, string source, string correlationId)
    {
        if (!body.TryGetProperty("className", out var classField) || classField.ValueKind != JsonValueKind.String
            || !body.TryGetProperty("id", out var idField) || idField.ValueKind is not (JsonValueKind.String or JsonValueKind.Number)
            || !body.TryGetProperty("eventType", out var eventField) || eventField.ValueKind != JsonValueKind.String)
            throw new JsonException("Missing related webhook identifiers.");

        var className = classField.GetString()!.Trim();
        var id = ConvertToString(idField)!.Trim();
        var eventType = eventField.GetString()!.Trim().ToLowerInvariant();
        if (className.Length is 0 or > 128 || className.Any(char.IsControl)
            || id.Length is 0 or > 20 || !id.All(char.IsAsciiDigit)
            || eventType is not ("create" or "update" or "delete"))
            throw new JsonException("Invalid related webhook identifiers.");

        // The dependency consumer accepts UUIDs only. Generate once here so replays keep the same ID.
        if (!(Guid.TryParseExact(correlationId, "D", out var uuid) || Guid.TryParseExact(correlationId, "N", out uuid))
            || uuid == Guid.Empty)
            correlationId = Guid.NewGuid().ToString("N");

        var identifiers = JsonSerializer.SerializeToElement(new
        {
            source, triggerType = "related", className, id, eventType, correlationId
        });
        return new CmdbWebhookEnvelope(source, eventType, className, id, correlationId, DateTimeOffset.UtcNow, identifiers)
        {
            IsRelated = true
        };
    }

    private static string? ReadString(JsonElement element, string[] propertyNames, string[] searchContainers)
    {
        if (element.ValueKind != JsonValueKind.Object)
        {
            return null;
        }

        foreach (var propertyName in propertyNames)
        {
            if (element.TryGetProperty(propertyName, out var value))
            {
                var result = ConvertToString(value);
                if (!string.IsNullOrWhiteSpace(result))
                {
                    return result;
                }
            }
        }

        foreach (var containerName in searchContainers)
        {
            if (element.TryGetProperty(containerName, out var child))
            {
                var result = ReadString(child, propertyNames, searchContainers);
                if (!string.IsNullOrWhiteSpace(result))
                {
                    return result;
                }
            }
        }

        return null;
    }

    private static string? ConvertToString(JsonElement value)
    {
        return value.ValueKind switch
        {
            JsonValueKind.String => value.GetString(),
            JsonValueKind.Number => value.GetRawText(),
            JsonValueKind.True => bool.TrueString,
            JsonValueKind.False => bool.FalseString,
            _ => null
        };
    }
}
