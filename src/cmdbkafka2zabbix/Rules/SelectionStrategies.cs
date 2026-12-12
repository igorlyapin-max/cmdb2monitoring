using System.Text.Json;

namespace CmdbKafka2Zabbix.Rules;

internal static class SelectionStrategies
{
    public const string First = "firstMatch";
    public const string All = "allMatches";

    private static readonly HashSet<string> Multiple =
        ["hostGroups", "templates", "tags", "hostMacros", "inventoryFields", "maintenances", "valueMaps"];
    private static readonly HashSet<string> Single =
        ["proxies", "proxyGroups", "interfaceProfiles", "hostStatuses", "tlsPskModes"];

    public static string Resolve(ConversionRulesDocument rules, string? profileName, string type)
    {
        if (!Multiple.Contains(type)) return First;
        var profile = rules.HostProfiles.FirstOrDefault(p =>
            string.Equals(p.Name, profileName, StringComparison.OrdinalIgnoreCase));
        return profile?.SelectionStrategies.GetValueOrDefault(type)
            ?? rules.SelectionStrategies.GetValueOrDefault(type) ?? All;
    }

    public static void ValidateCasing(JsonElement root, List<string> errors)
    {
        // The provider deserializes property names case-insensitively. Inspect the original keys.
        if (root.ValueKind != JsonValueKind.Object) return;
        Check(root, "$");
        foreach (var property in root.EnumerateObject())
        {
            if (!property.Name.Equals("hostProfiles", StringComparison.OrdinalIgnoreCase)
                || property.Value.ValueKind != JsonValueKind.Array) continue;
            var index = 0;
            foreach (var profile in property.Value.EnumerateArray())
                Check(profile, $"hostProfiles[{index++}]");
        }

        void Check(JsonElement owner, string path)
        {
            if (owner.ValueKind != JsonValueKind.Object) return;
            foreach (var property in owner.EnumerateObject())
                if (property.Name.Equals("selectionStrategies", StringComparison.OrdinalIgnoreCase)
                    && !property.NameEquals("selectionStrategies"))
                    errors.Add($"{path}.{property.Name} must be spelled selectionStrategies.");
        }
    }

    public static void Validate(Dictionary<string, string>? values, string path, List<string> errors)
    {
        if (values is null)
        {
            errors.Add($"{path}.selectionStrategies must be an object.");
            return;
        }
        foreach (var (key, mode) in values)
        {
            if (!Multiple.Contains(key) && !Single.Contains(key))
                errors.Add($"{path}.selectionStrategies.{key} is not supported.");
            else if (mode != First && (mode != All || !Multiple.Contains(key)))
                errors.Add($"{path}.selectionStrategies.{key} must be {(Multiple.Contains(key) ? "firstMatch or allMatches" : "firstMatch")}.");
        }
    }
}
