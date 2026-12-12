using System.Globalization;

namespace CmdbKafka2Zabbix.Rules;

internal static class IPv4Set
{
    private readonly record struct Interval(long Start, long End);

    public static bool Supports(string op) => op is "ipv4equals" or "ipv4notequals" or "ipv4in" or "ipv4notin"
        or "ipv4contains" or "ipv4notcontains" or "ipv4intersects" or "ipv4notintersects";

    public static bool? Compare(string op, string left, string right)
    {
        var a = Parse(left);
        var b = Parse(right);
        if (a is null || b is null) return null;
        return op switch
        {
            "ipv4equals" => a.SequenceEqual(b),
            "ipv4notequals" => !a.SequenceEqual(b),
            "ipv4in" => Contains(b, a),
            "ipv4notin" => !Contains(b, a),
            "ipv4contains" => Contains(a, b),
            "ipv4notcontains" => !Contains(a, b),
            "ipv4intersects" => Intersects(a, b),
            "ipv4notintersects" => !Intersects(a, b),
            _ => null
        };
    }

    private static bool Contains(List<Interval> outer, List<Interval> inner)
    {
        var i = 0;
        foreach (var range in inner)
        {
            while (i < outer.Count && outer[i].End < range.Start) i++;
            if (i == outer.Count || outer[i].Start > range.Start || outer[i].End < range.End) return false;
        }
        return true;
    }

    private static bool Intersects(List<Interval> a, List<Interval> b)
    {
        var i = 0;
        foreach (var range in a)
        {
            while (i < b.Count && b[i].End < range.Start) i++;
            if (i < b.Count && b[i].Start <= range.End) return true;
        }
        return false;
    }

    private static string[]? Tokens(string text)
    {
        if (string.IsNullOrWhiteSpace(text) || text.Length > 65536) return null;
        var groups = text.Split(',');
        if (groups.Any(string.IsNullOrWhiteSpace)) return null;
        return groups.SelectMany(group => group.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)).ToArray();
    }

    // A placeholder can supply an entire list, a range endpoint or part of an address.
    public static bool ValidTemplate(string text)
    {
        var tokens = Tokens(text);
        return tokens is not null && tokens.All(token =>
        {
            if (!token.Contains('#')) return ParseInterval(token) is not null;
            var sides = token.Split('/', '-');
            if (sides.Length > 2 || sides.Any(s => s.Length == 0 || s.Any(c => !char.IsAsciiDigit(c) && c != '.' && c != '#'))) return false;
            if (!ValidAddressTemplate(sides[0])) return false;
            if (sides.Length == 1) return true;
            if (token.Contains('/')) return ValidAddressTemplate(sides[1], true);
            return ValidAddressTemplate(sides[1]) && PossibleRange(sides[0], sides[1]);
        });
    }

    // A differing fixed prefix determines the order even before substitution.
    private static bool PossibleRange(string start, string end)
    {
        var left = start.Split('.');
        var right = end.Split('.');
        for (var i = 0; i < Math.Min(left.Length, right.Length); i++)
        {
            if (left[i].Contains('#') || right[i].Contains('#')) return true;
            if (left[i] != right[i]) return Number(left[i]) < Number(right[i]);
        }
        return true;
    }

    private static bool ValidNumberTemplate(string part, int limit)
    {
        if (part.Length is 0 or > 3 || (part.Length > 1 && part[0] == '0')) return false;
        var minimum = part.Replace('#', '0');
        if (part[0] == '#') minimum = "1" + minimum[1..];
        return Number(minimum) <= limit;
    }

    private static bool ValidAddressTemplate(string text, bool mask = false)
    {
        if (!text.Contains('#')) return mask ? Size(text) is not null : Address(text) is not null;
        if (mask && !text.Contains('.')) return ValidNumberTemplate(text, 32);
        var parts = text.Split('.');
        if (parts.Length > 4 || !parts.All(part => ValidNumberTemplate(part, 255))) return false;
        if (!mask || parts.Length < 4) return true;

        // Only 31 non-ambiguous prefixes, each with a normal and inverse mask.
        bool Matches(long candidate)
        {
            for (var i = 0; i < 4; i++)
                if (!parts[i].Contains('#') && Number(parts[i]) != ((candidate >> (24 - 8 * i)) & 255)) return false;
            return true;
        }
        for (var bits = 1; bits < 32; bits++)
        {
            var wildcard = (1L << bits) - 1;
            if (Matches(wildcard) || Matches(uint.MaxValue - wildcard)) return true;
        }
        return false;
    }

    private static List<Interval>? Parse(string text)
    {
        var tokens = Tokens(text);
        if (tokens is null) return null;
        var ranges = new List<Interval>();
        foreach (var token in tokens)
        {
            if (ParseInterval(token) is not { } range) return null;
            ranges.Add(range);
        }
        ranges.Sort((a, b) => a.Start.CompareTo(b.Start));
        var merged = new List<Interval>();
        foreach (var range in ranges)
        {
            if (merged.Count == 0 || range.Start > merged[^1].End + 1) merged.Add(range);
            else merged[^1] = new(merged[^1].Start, Math.Max(merged[^1].End, range.End));
        }
        return merged;
    }

    private static Interval? ParseInterval(string token)
    {
        var parts = token.Split('/', '-');
        if (parts.Length > 2 || Address(parts[0]) is not long start) return null;
        if (parts.Length == 1) return new(start, start);
        if (token.Contains('-')) return Address(parts[1]) is long end && end >= start ? new(start, end) : null;
        if (Size(parts[1]) is not long size) return null;
        var network = start - start % size;
        return new(network, network + size - 1);
    }

    private static long? Size(string text)
    {
        if (text.Length <= 2 && Number(text) is int prefix && prefix <= 32) return 1L << (32 - prefix);
        if (Address(text) is not long mask || mask is 0 or uint.MaxValue) return null;
        var wildcard = mask >= (1L << 31) ? uint.MaxValue - mask : mask;
        return (wildcard & (wildcard + 1)) == 0 ? wildcard + 1 : null;
    }

    private static int? Number(string text) =>
        text.Length is > 0 and <= 3 && (text.Length == 1 || text[0] != '0') && text.All(char.IsAsciiDigit)
            ? int.Parse(text, CultureInfo.InvariantCulture) : null;

    private static long? Address(string text)
    {
        var octets = text.Split('.');
        if (octets.Length != 4) return null;
        long result = 0;
        foreach (var octet in octets)
        {
            if (Number(octet) is not int n || n > 255) return null;
            result = result * 256 + n;
        }
        return result;
    }
}
