namespace Cmdb2Monitoring.Kafka;

internal static class ZabbixHostNames
{
    public static bool Valid(string? host, string? name) =>
        !string.IsNullOrWhiteSpace(host) && host.Length <= 128
        && host.All(c => char.IsAsciiLetterOrDigit(c) || c is '.' or '-' or '_' or ' ')
        && !string.IsNullOrWhiteSpace(name) && name.Length <= 128 && !name.Any(char.IsControl);
}
