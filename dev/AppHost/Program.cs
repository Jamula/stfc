var builder = DistributedApplication.CreateBuilder(args);

builder.AddViteApp("web", "../../web")
    .WithEnvironment("STFC_LOCAL_OTEL", "1")
    .WithEnvironment("OTEL_EXPORTER_OTLP_PROTOCOL", "grpc")
    .WithEnvironment("OTEL_METRICS_EXPORTER", "otlp");

builder.Build().Run();
