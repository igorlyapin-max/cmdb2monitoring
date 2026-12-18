using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using CmdbKafka2Zabbix.Configuration;
using Microsoft.Extensions.Options;

namespace CmdbKafka2Zabbix.Conversion;

public sealed class HostBindingLookupException(Exception inner)
    : Exception("CMDBuild host binding lookup failed.", inner);

public sealed class CmdbZabbixHostBindingResolver(
    HttpClient httpClient,
    IOptions<CmdbuildOptions> options,
    ILogger<CmdbZabbixHostBindingResolver> logger) : ICmdbZabbixHostBindingResolver
{
    public async Task<string?> ResolveHostIdAsync(
        CmdbSourceEvent source,
        string hostProfile,
        bool isMainProfile,
        CancellationToken cancellationToken)
    {
        var currentOptions = options.Value;
        if (!currentOptions.Enabled || !currentOptions.HostBindingLookupEnabled)
        {
            return null;
        }

        var sourceClass = source.ClassName ?? source.EntityType;
        if (string.IsNullOrWhiteSpace(sourceClass) || string.IsNullOrWhiteSpace(source.EntityId))
        {
            return null;
        }

        try
        {
            if (!currentOptions.CanResolveHostBindings)
                throw new InvalidOperationException("CMDBuild binding lookup is not configured.");
            return isMainProfile
                ? await ResolveMainHostIdAsync(sourceClass, source.EntityId, hostProfile, cancellationToken)
                : await ResolveAdditionalHostIdAsync(sourceClass, source.EntityId, hostProfile, cancellationToken);
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or JsonException or InvalidOperationException)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (isMainProfile && ex is HttpRequestException { StatusCode: System.Net.HttpStatusCode.NotFound }
                && string.Equals(source.EventType, "delete", StringComparison.OrdinalIgnoreCase)) return null;
            if (string.Equals(source.EventType, "update", StringComparison.OrdinalIgnoreCase)
                || string.Equals(source.EventType, "delete", StringComparison.OrdinalIgnoreCase))
            {
                logger.LogWarning("CMDBuild binding lookup failed ({ErrorType}), skipping operation for profile {HostProfile}",
                    ex.GetType().Name, hostProfile);
                throw new HostBindingLookupException(ex);
            }
            logger.LogWarning(
                "Failed to resolve stored Zabbix host binding ({ErrorType}), profile {HostProfile}; converter will use fallback host.get if route allows it",
                ex.GetType().Name,
                hostProfile);
            return null;
        }
    }

    private async Task<string?> ResolveMainHostIdAsync(
        string sourceClass,
        string sourceCardId,
        string hostProfile,
        CancellationToken cancellationToken)
    {
        using var document = await GetJsonAsync(
            $"/classes/{Uri.EscapeDataString(sourceClass)}/cards/{Uri.EscapeDataString(sourceCardId)}",
            cancellationToken);
        var data = ReadDataObject(document.RootElement);
        var hostId = ReadHostId(data, options.Value.MainHostIdAttributeName, allowEmpty: true);
        if (!string.IsNullOrWhiteSpace(hostId))
        {
            logger.LogInformation(
                "Resolved stored Zabbix host binding from {Attribute}, profile {HostProfile}",
                options.Value.MainHostIdAttributeName,
                hostProfile);
        }

        return hostId;
    }

    private async Task<string?> ResolveAdditionalHostIdAsync(
        string sourceClass,
        string sourceCardId,
        string hostProfile,
        CancellationToken cancellationToken)
    {
        using var document = await GetJsonAsync(
            BuildBindingLookupPath(sourceClass, sourceCardId, hostProfile),
            cancellationToken);

        string? resolved = null;
        var outsideScope = false;
        foreach (var card in ReadDataArray(document.RootElement))
        {
            if (card.ValueKind != JsonValueKind.Object)
                throw new JsonException("Expected a CMDBuild binding card.");
            if (!Same(ReadString(card, "OwnerClass"), sourceClass)
                || !Same(ReadString(card, "OwnerCardId"), sourceCardId)
                || !Same(ReadString(card, "HostProfile"), hostProfile))
            {
                outsideScope = true;
                continue;
            }

            var status = ReadString(card, "BindingStatus");
            if (IsDeleted(status)) continue;
            if (!Same(status, "active")) throw new JsonException("Invalid binding status.");
            var hostId = ReadHostId(card, "ZabbixHostId", allowEmpty: false);
            if (resolved != null && resolved != hostId) throw new JsonException("Conflicting active host bindings.");
            resolved = hostId;
        }

        if (resolved == null && outsideScope)
            throw new JsonException("Binding lookup returned unrelated cards without a confirmed active match.");
        if (resolved != null)
            logger.LogInformation("Resolved stored Zabbix host binding from {BindingClass}, profile {HostProfile}",
                options.Value.BindingClassName, hostProfile);
        return resolved;
    }

    private string BuildBindingLookupPath(string sourceClass, string sourceCardId, string hostProfile)
    {
        var filter = JsonSerializer.Serialize(new
        {
            attribute = new
            {
                and = new[]
                {
                    BindingFilter("OwnerClass", sourceClass),
                    BindingFilter("OwnerCardId", sourceCardId),
                    BindingFilter("HostProfile", hostProfile)
                }
            }
        });

        return $"/classes/{Uri.EscapeDataString(options.Value.BindingClassName)}/cards"
            + $"?limit={Math.Max(1, options.Value.BindingLookupLimit)}"
            + $"&filter={Uri.EscapeDataString(filter)}";
    }

    private static object BindingFilter(string attribute, string value)
    {
        return new
        {
            simple = new
            {
                attribute,
                @operator = "equal",
                value = new[] { value }
            }
        };
    }

    private async Task<JsonDocument> GetJsonAsync(string path, CancellationToken cancellationToken)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(TimeSpan.FromMilliseconds(options.Value.RequestTimeoutMs));

        using var request = new HttpRequestMessage(HttpMethod.Get, $"{BaseUrl()}{path}");
        var token = Convert.ToBase64String(Encoding.UTF8.GetBytes($"{options.Value.Username}:{options.Value.Password}"));
        request.Headers.Authorization = new AuthenticationHeaderValue("Basic", token);
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));

        using var response = await httpClient.SendAsync(request, timeout.Token);
        response.EnsureSuccessStatusCode();
        await using var stream = await response.Content.ReadAsStreamAsync(timeout.Token);
        var document = await JsonDocument.ParseAsync(stream, cancellationToken: timeout.Token);
        if (document.RootElement.ValueKind == JsonValueKind.Object
            && (!document.RootElement.TryGetProperty("success", out var success) || success.ValueKind == JsonValueKind.True))
            return document;
        document.Dispose();
        throw new JsonException("CMDBuild binding lookup returned an unsuccessful response.");
    }

    private string BaseUrl()
    {
        return options.Value.BaseUrl.TrimEnd('/');
    }

    private static JsonElement[] ReadDataArray(JsonElement root)
    {
        if (root.ValueKind == JsonValueKind.Object
            && root.TryGetProperty("data", out var data)
            && data.ValueKind == JsonValueKind.Array)
        {
            return data.EnumerateArray().Select(item => item.Clone()).ToArray();
        }

        throw new JsonException("Expected CMDBuild binding list.");
    }

    private static JsonElement ReadDataObject(JsonElement root)
    {
        if (root.ValueKind == JsonValueKind.Object
            && root.TryGetProperty("data", out var data)
            && data.ValueKind == JsonValueKind.Object)
        {
            return data.Clone();
        }

        throw new JsonException("Expected CMDBuild card data.");
    }

    private static string? ReadHostId(JsonElement card, string field, bool allowEmpty)
    {
        var value = ReadString(card, field)?.Trim();
        if (allowEmpty && string.IsNullOrEmpty(value)) return null;
        if (!ulong.TryParse(value, System.Globalization.NumberStyles.None,
                System.Globalization.CultureInfo.InvariantCulture, out var id) || id == 0)
            throw new JsonException("Invalid CMDBuild binding host ID.");
        return value;
    }

    private static string? ReadString(JsonElement element, string propertyName)
    {
        if (element.ValueKind != JsonValueKind.Object)
        {
            return null;
        }

        foreach (var property in element.EnumerateObject())
        {
            if (!string.Equals(property.Name, propertyName, StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            return property.Value.ValueKind switch
            {
                JsonValueKind.String => property.Value.GetString(),
                JsonValueKind.Number => property.Value.GetRawText(),
                JsonValueKind.Null => null,
                _ => throw new JsonException("Expected a scalar binding field.")
            };
        }

        throw new JsonException("Missing required CMDBuild binding attribute.");
    }

    private static bool Same(string? left, string? right)
    {
        return string.Equals(left ?? string.Empty, right ?? string.Empty, StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsDeleted(string? bindingStatus)
    {
        return string.Equals(bindingStatus, "deleted", StringComparison.OrdinalIgnoreCase);
    }
}
