using System.Text.RegularExpressions;

namespace CmdbKafka2Zabbix.Rules;

public static class ConditionEvaluator
{
    private static readonly TimeSpan Timeout = TimeSpan.FromMilliseconds(500);
    private static readonly Regex Placeholder = new(@"\$\{([a-zA-Z0-9_]+(?:\|[a-zA-Z0-9_]+)*)\}", RegexOptions.CultureInvariant, Timeout);

    private static string Operand(ConditionExpression node, string op) =>
        op is "regex" or "notregex" ? node.Pattern ?? "" :
        op is "equals" or "notequals" || IPv4Set.Supports(op) ? node.Value ?? "" : "";

    internal static string Template(ConditionExpression node, string op) => Placeholder.Replace(Operand(node, op), "#");

    // Literal escaping is only safe outside character classes and escape sequences.
    internal static bool UnsafeRegexSubstitution(string pattern)
    {
        var depth = 0;
        for (var i = 0; i < pattern.Length; i++)
        {
            if (pattern[i] == '\\')
            {
                if (pattern.AsSpan(++i).StartsWith("${", StringComparison.Ordinal)) return true;
            }
            else if (pattern[i] == '[' && (depth == 0 || pattern[i - 1] == '-'))
            {
                // Include class subtraction and a leading literal ']'.
                depth++;
                if (i + 1 < pattern.Length && pattern[i + 1] == '^') i++;
                if (i + 1 < pattern.Length && pattern[i + 1] == ']') i++;
            }
            else if (depth > 0 && pattern[i] == ']') depth--;
            else if (depth > 0 && pattern.AsSpan(i).StartsWith("${", StringComparison.Ordinal)) return true;
        }
        return false;
    }

    internal static IEnumerable<string> Dependencies(ConditionExpression node)
    {
        var op = node.Operator.Trim().ToLowerInvariant();
        if (op is "all" or "any" or "not") return node.Items.SelectMany(Dependencies);
        return Placeholder.Matches(Operand(node, op)).SelectMany(match => match.Groups[1].Value.Split('|'));
    }

    public static bool Matches(ConditionExpression expression, Func<string, string?> read, Action<string, string>? diagnostic = null)
        => Evaluate(expression, read, diagnostic) == true;

    // Unknown is distinct from false: negating a missing substitution must not select a host.
    private static bool? Evaluate(ConditionExpression node, Func<string, string?> read, Action<string, string>? diagnostic)
    {
        var op = node.Operator.Trim().ToLowerInvariant();
        if (op == "always") return true;
        if (op == "not") return node.Items.Length == 1 ? !Evaluate(node.Items[0], read, diagnostic) : false;
        if (op is "all" or "any")
        {
            if (node.Items.Length == 0) return false;
            var decisive = op == "any";
            bool? result = !decisive;
            foreach (var child in node.Items)
            {
                var match = Evaluate(child, read, diagnostic);
                if (match == decisive) return decisive;
                if (match is null) result = null;
            }
            return result;
        }

        var left = read(node.Field);
        if (op == "exists") return !string.IsNullOrWhiteSpace(left);
        if (op == "empty") return string.IsNullOrWhiteSpace(left);
        var text = Operand(node, op);
        bool? Invalid(string reason)
        {
            diagnostic?.Invoke(op, reason);
            return null;
        }

        if (string.IsNullOrWhiteSpace(text)) return Invalid("invalid_right_operand");
        var dynamicValue = text.Contains("${", StringComparison.Ordinal);
        var regex = op is "regex" or "notregex";
        if (regex && dynamicValue && UnsafeRegexSubstitution(text)) return Invalid("invalid_regex_substitution");
        if (string.IsNullOrWhiteSpace(left))
            return dynamicValue || IPv4Set.Supports(op) ? Invalid("missing_left_operand") : false;

        var missing = false;
        var right = dynamicValue ? Placeholder.Replace(text, match =>
        {
            foreach (var field in match.Groups[1].Value.Split('|'))
            {
                var value = read(field)?.Trim();
                if (!string.IsNullOrEmpty(value)) return regex ? Regex.Escape(value) : value;
            }
            missing = true;
            return "";
        }) : text;
        if (missing) return Invalid("missing_right_operand");
        if (IPv4Set.Supports(op)) return IPv4Set.Compare(op, left, right) ?? Invalid("invalid_ipv4_set");
        if (op is "equals" or "notequals")
        {
            var equal = string.Equals(left, right, StringComparison.OrdinalIgnoreCase);
            return op == "equals" ? equal : !equal;
        }
        if (!regex) return false;
        try
        {
            var match = Regex.IsMatch(left, right, RegexOptions.CultureInvariant, Timeout);
            return op == "regex" ? match : !match;
        }
        catch (RegexMatchTimeoutException) { return Invalid("regex_timeout"); }
        catch (ArgumentException) { return Invalid("invalid_regex"); }
    }
}
