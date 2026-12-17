namespace Cmdb2Monitoring.Kafka;

// A host.create after update is a writer decision, never an incoming update command.
internal static class ZabbixEventRoute
{
    public static string? Method(string? eventType) => eventType?.ToLowerInvariant() switch
    {
        "create" => "host.create",
        "update" => "host.update",
        "delete" => "host.delete",
        _ => null
    };

    public static bool Matches(string? eventType, string? method, string? fallbackFor, bool createOnMiss)
    {
        var expected = Method(eventType);
        if (expected is null) return false;
        if (method == "host.get")
            return expected != "host.create" && fallbackFor == expected && createOnMiss == (expected == "host.update");
        return method == expected && string.IsNullOrEmpty(fallbackFor) && !createOnMiss;
    }
}
