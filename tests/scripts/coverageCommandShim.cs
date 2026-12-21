using System;
using System.Diagnostics;
using System.IO;
using System.Text;

class Program {
  static string[] Args;

  static int Main(string[] args) {
    Args = args;
    string exe = Path.GetFileNameWithoutExtension(Environment.GetCommandLineArgs()[0]).ToLowerInvariant();
    string role = Environment.GetEnvironmentVariable("FAKE_ROLE");
    if (string.IsNullOrEmpty(role)) role = exe;
    if (role == "gh") return RunGh();
    return RunGit();
  }

  static bool IsBatch() {
    return Args.Length >= 2 && Args[0] == "cat-file" && Args[1] == "--batch";
  }

  static bool IsBatchCheck() {
    return Args.Length >= 2 && Args[0] == "cat-file" && Args[1].StartsWith("--batch-check");
  }

  static int RunGit() {
    string mode = Environment.GetEnvironmentVariable("FAKE_GIT_MODE") ?? "";
    if (mode == "batch-fail" && IsBatch()) {
      Console.Error.WriteLine("forced git failure");
      return 1;
    }
    if (mode == "batch-missing" && IsBatch()) {
      Console.Out.Write("deadbeef missing\n");
      return 0;
    }
    if (mode == "batch-not-blob" && IsBatch()) {
      Console.Out.Write("deadbeef commit 1\n");
      return 0;
    }
    if (mode == "batch-bad-size" && IsBatch()) {
      Console.Out.Write("deadbeef blob nope\n");
      return 0;
    }
    if (mode == "batch-truncated" && IsBatch()) {
      Console.Out.Write("deadbeef blob 50\nshort\n");
      return 0;
    }
    if (mode == "batch-header" && IsBatch()) {
      Console.Out.Write("no-newline");
      return 0;
    }
    if (mode == "batch-empty" && IsBatch()) return 0;
    if (mode == "bad-peel" && IsBatchCheck()) {
      Console.Out.Write("abc blob\n");
      return 0;
    }
    if ((mode == "short-inventory" || mode == "bad-type") && IsBatchCheck()) {
      string text = new StreamReader(Console.OpenStandardInput()).ReadToEnd();
      if (text.IndexOf("^{", StringComparison.Ordinal) >= 0) return DelegateWithInput(text);
      Console.Out.Write(mode == "bad-type" ? "abc widget\n" : "abc blob\n");
      return 0;
    }
    if (mode == "tag-incomplete" && Args.Length >= 2 && Args[0] == "cat-file" && Args[1] == "-p") {
      Console.Out.Write("not a tag object\n");
      return 0;
    }
    if (mode == "tag-payload-fail" && Args.Length >= 2 && Args[0] == "cat-file" && Args[1] == "-p" && Increment() >= 3) {
      Console.Error.WriteLine("forced tag payload failure");
      return 1;
    }
    if (IsBatch() || IsBatchCheck()) {
      string text = new StreamReader(Console.OpenStandardInput()).ReadToEnd();
      return DelegateWithInput(text);
    }
    return Delegate();
  }

  static int RunGh() {
    string mode = Environment.GetEnvironmentVariable("FAKE_GH_MODE") ?? "success";
    string query = "";
    bool hasCursor = false;
    foreach (string arg in Args) {
      if (arg.StartsWith("query=")) query = arg.Substring("query=".Length);
      if (arg.StartsWith("endCursor=")) hasCursor = true;
    }
    if (mode == "errors") {
      Console.Out.Write("{\"errors\":[{\"message\":\"nope\"}]}");
      return 0;
    }
    if (mode == "incomplete") {
      Console.Out.Write("{\"data\":{\"repository\":{\"pullRequest\":null}}}");
      return 0;
    }
    if (mode == "fail") {
      Console.Error.WriteLine("gh unavailable");
      return 1;
    }
    string connection = query.IndexOf("comments(", StringComparison.Ordinal) >= 0 ? "comments" : "reviews";
    string revision = new string('a', 40);
    string pageInfo = hasCursor
      ? "\"hasNextPage\":false"
      : "\"hasNextPage\":true,\"endCursor\":\"page-2\"";
    string nodes = mode == "blocked"
      ? "[]"
      : connection == "comments"
        ? "[{\"author\":{\"login\":\"cyrusjamula\"},\"body\":\"**APPROVE**\\nData approved this PR.\\nReviewed revision: `" + revision + "`\",\"createdAt\":\"2026-12-06T11:00:00Z\"}]"
        : "[{\"author\":{\"login\":\"cyrusjamula\"},\"state\":\"APPROVED\",\"body\":\"**APPROVE**\\nData approved this PR.\",\"submittedAt\":\"2026-12-06T11:00:00Z\",\"commit\":{\"oid\":\"" + revision + "\"}}]";
    Console.Out.Write("{\"data\":{\"repository\":{\"pullRequest\":{\"number\":90,\"title\":\"fixture\",\"state\":\"OPEN\",\"isDraft\":false,\"mergedAt\":null,\"headRefOid\":\"" + revision + "\",\"" + connection + "\":{\"pageInfo\":{" + pageInfo + "},\"nodes\":" + nodes + "}}}}}");
    return 0;
  }

  static int Increment() {
    string path = Environment.GetEnvironmentVariable("FAKE_GIT_COUNT_FILE");
    int count = 0;
    if (!string.IsNullOrEmpty(path) && File.Exists(path)) int.TryParse(File.ReadAllText(path), out count);
    count++;
    if (!string.IsNullOrEmpty(path)) File.WriteAllText(path, count.ToString());
    return count;
  }

  static int Delegate() {
    var psi = StartInfo();
    psi.UseShellExecute = false;
    using (var proc = Process.Start(psi)) {
      proc.WaitForExit();
      return proc.ExitCode;
    }
  }

  static int DelegateWithInput(string input) {
    var psi = StartInfo();
    psi.RedirectStandardInput = true;
    psi.RedirectStandardOutput = true;
    psi.RedirectStandardError = true;
    using (var proc = Process.Start(psi)) {
      proc.StandardInput.Write(input);
      proc.StandardInput.Close();
      string stdout = proc.StandardOutput.ReadToEnd();
      string stderr = proc.StandardError.ReadToEnd();
      proc.WaitForExit();
      Console.Out.Write(stdout);
      Console.Error.Write(stderr);
      return proc.ExitCode;
    }
  }

  static ProcessStartInfo StartInfo() {
    var psi = new ProcessStartInfo();
    psi.FileName = Environment.GetEnvironmentVariable("REAL_GIT");
    psi.UseShellExecute = false;
    var builder = new StringBuilder();
    foreach (string arg in Args) {
      if (builder.Length > 0) builder.Append(' ');
      builder.Append(Quote(arg));
    }
    psi.Arguments = builder.ToString();
    return psi;
  }

  static string Quote(string arg) {
    if (arg == null || arg.Length == 0) return "\"\"";
    if (arg.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0) return arg;
    return "\"" + arg.Replace("\"", "\\\"") + "\"";
  }
}
