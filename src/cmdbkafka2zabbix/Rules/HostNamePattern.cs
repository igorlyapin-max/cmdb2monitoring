using System.Text.RegularExpressions;

namespace CmdbKafka2Zabbix.Rules;

internal static class HostNamePattern
{
    private static readonly Regex Placeholder = new(@"\$\{([a-zA-Z0-9_]+(?:\|[a-zA-Z0-9_]+)*)\}", RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(100));

    public static IEnumerable<string>? Fields(string? pattern)
    {
        if (string.IsNullOrWhiteSpace(pattern) || pattern.Length > 512 || Placeholder.Replace(pattern, "").Contains("${", StringComparison.Ordinal))
            return null;
        return Placeholder.Matches(pattern).SelectMany(match => match.Groups[1].Value.Split('|'));
    }

    public static string Render(string pattern, Func<string, string?> read)
    {
        if (Fields(pattern) is null) return "";
        var missing = false;
        var value = Placeholder.Replace(pattern, match =>
        {
            var selected = match.Groups[1].Value.Split('|').Select(field => read(field)?.Trim()).FirstOrDefault(value => !string.IsNullOrEmpty(value));
            missing |= selected is null;
            return selected ?? "";
        });
        return missing ? "" : value.Trim();
    }

    public static bool IsValidTechnicalName(string value) =>
        value.Length is > 0 and <= 128 && value.All(c => char.IsAsciiLetterOrDigit(c) || c is '.' or '-' or '_' or ' ');

    public static bool IsValidVisibleName(string value) => value.Length is > 0 and <= 128 && !value.Any(char.IsControl);
}
