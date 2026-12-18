using System.Net.Http.Headers;
using ZabbixRequests2Api.Zabbix;

namespace ZabbixRequests2Api.Processing;

public sealed class LifecycleApprovalClient(HttpClient http, IConfiguration config, IHostEnvironment environment)
{
    public async Task<string> SendAsync(string command, ZabbixRequestDocument request, string hostId, string? host,
        CancellationToken cancellationToken)
    {
        var token = config["DEPENDENCIES_ADMIN_TOKEN"];
        if (string.IsNullOrWhiteSpace(token) || !Uri.TryCreate(config["DEPENDENCIES_URL"], UriKind.Absolute, out var url)
            || url.Scheme is not ("http" or "https") || url.UserInfo.Length > 0
            || environment.IsProduction() && url.GetLeftPart(UriPartial.Authority) != "http://cmdbdependencies2kafka:8080")
            return "unavailable";
        var intent = request.Lifecycle!;
        using var message = new HttpRequestMessage(HttpMethod.Post, new Uri(url, "/admin/lifecycle/" + command));
        message.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        message.Content = JsonContent.Create(new
        {
            intent.OperationId, intent.Revision, intent.Reason, intent.Approval, request.Identity,
            className = request.SourceClass, card = request.SourceCardId, profile = request.HostProfileName, hostId, host
        });
        try
        {
            using var response = await http.SendAsync(message, cancellationToken);
            return response.IsSuccessStatusCode ? "ok" : response.StatusCode == System.Net.HttpStatusCode.Conflict
                ? "stale" : "unavailable";
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException && !cancellationToken.IsCancellationRequested)
        {
            return "unavailable";
        }
    }
}
