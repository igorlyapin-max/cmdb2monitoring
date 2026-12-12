using System.Reflection;
using Confluent.Kafka;

// No Kafka handles are created. Only delivery and offset commit are part of this test boundary.
sealed class RecordingKafka
{
    public List<(string Topic, Message<string, string> Message)> Sent { get; } = [];
    public List<string> Sequence { get; } = [];
    public string? FailTopic { get; init; }

    public IProducer<string, string> Producer => Proxy<IProducer<string, string>>((method, args) =>
    {
        if (method.Name != "ProduceAsync") throw new NotSupportedException(method.Name);
        var topic = (string)args[0]!;
        var message = (Message<string, string>)args[1]!;
        if (topic == FailTopic) throw new IOException("Delivery failed");
        Sequence.Add(topic);
        Sent.Add((topic, message));
        return Task.FromResult(new DeliveryResult<string, string>
        {
            Topic = topic, Message = message, Partition = 0, Offset = Sent.Count - 1
        });
    });

    public IConsumer<string, string> Consumer => Proxy<IConsumer<string, string>>((method, _) =>
    {
        if (method.Name != "Commit") throw new NotSupportedException(method.Name);
        Sequence.Add("commit");
        return null;
    });

    private static T Proxy<T>(Func<MethodInfo, object?[], object?> call) where T : class
    {
        var instance = DispatchProxy.Create<T, KafkaProxy>();
        ((KafkaProxy)(object)instance).Call = call;
        return instance;
    }

    public class KafkaProxy : DispatchProxy
    {
        public Func<MethodInfo, object?[], object?> Call { get; set; } = null!;
        protected override object? Invoke(MethodInfo? method, object?[]? args) => Call(method!, args!);
    }
}
