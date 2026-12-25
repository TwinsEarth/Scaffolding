// 性能模式—启动器（V2 休眠/性能提权入口）
// 职责：接收主程序 --instance/--mode 意图，按需提权，重启客户端并把模式
// 通过 --mode=<mode> 与 JIAOSHOUJIA_MODE 传给新进程；不直接调用模式 API。
//
// Build:
//   csc.exe /nologo /target:winexe /platform:x64 /optimize+ /out:性能模式—启动器.exe
//     JiaoshoujiaLauncher.cs /win32icon:性能模式—启动器.ico
//     /reference:System.Windows.Forms.dll /reference:System.Drawing.dll
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyTitle("性能模式—启动器")]
[assembly: System.Reflection.AssemblyDescription("DSH 模式 V2 提权启动器")]
[assembly: System.Reflection.AssemblyProduct("DeepSeek Harness")]
[assembly: System.Reflection.AssemblyVersion("2.0.4.0")]
[assembly: System.Reflection.AssemblyFileVersion("2.0.4.0")]

internal static class DshModeLauncher
{
    private const string ExeName = "DeepSeek Harness.exe";
    private const string LauncherName = "性能模式—启动器.exe";

    [STAThread]
    private static int Main(string[] args)
    {
        string instance = "";
        string mode = "";
        string userDataDir = "";
        for (int i = 0; i < args.Length; i++)
        {
            string current = args[i] ?? "";
            if (current.StartsWith("--instance=", StringComparison.OrdinalIgnoreCase))
                instance = current.Substring("--instance=".Length).Trim();
            else if (string.Equals(current, "--instance", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length
                && !(args[i + 1] ?? "").StartsWith("--", StringComparison.Ordinal))
                instance = (args[++i] ?? "").Trim();
            else if (current.StartsWith("--user-data-dir=", StringComparison.OrdinalIgnoreCase))
                userDataDir = current.Substring("--user-data-dir=".Length).Trim();
            else if (string.Equals(current, "--user-data-dir", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length
                && !(args[i + 1] ?? "").StartsWith("--", StringComparison.Ordinal))
                userDataDir = (args[++i] ?? "").Trim();
            else if (current.StartsWith("--mode=", StringComparison.OrdinalIgnoreCase))
                mode = current.Substring("--mode=".Length).Trim();
            else if (string.Equals(current, "--mode", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length
                && !(args[i + 1] ?? "").StartsWith("--", StringComparison.Ordinal))
                mode = (args[++i] ?? "").Trim();
        }
        mode = NormalizeMode(mode);
        string baseDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
        string exe = Path.Combine(baseDir, ExeName);
        Log("start mode=" + mode + " instance=" + (instance.Length == 0 ? "<none>" : instance) + " elevated=" + IsElevated());

        if (!File.Exists(exe))
        {
            Log("missing client exe: " + exe);
            ShowError("找不到客户端主程序：\n" + exe);
            return 2;
        }

        bool needsElevation = mode == "performance" || mode == "hibernate";
        if (needsElevation && !IsElevated())
        {
            Log("relaunching launcher elevated");
            if (RelaunchElevated(args)) return 0;
            return 3;
        }

        int running = FindRunning(exe);
        if (running > 0)
        {
            if (mode == "standard")
            {
                // 标准模式不需要打断正在运行的客户端；胶囊会自行显示真实状态。
                Log("client already running pid=" + running + ", standard mode no-op");
                return 0;
            }
            Log("stopping client pid=" + running);
            if (!StopClient(exe, running))
            {
                ShowError("无法关闭正在运行的客户端，请手动退出后重试。");
                return 4;
            }
        }

        try
        {
            ProcessStartInfo start = new ProcessStartInfo(exe);
            start.UseShellExecute = false;
            start.WorkingDirectory = baseDir;
            start.Arguments = "--mode=" + mode + (userDataDir.Length > 0 ? " --user-data-dir=" + Quote(userDataDir) : "");
            start.EnvironmentVariables["JIAOSHOUJIA_MODE"] = mode;
            if (instance.Length > 0) start.EnvironmentVariables["JIAOSHOUJIA_INSTANCE_ID"] = instance;
            Process started = Process.Start(start);
            Log("started client pid=" + (started == null ? 0 : started.Id) + " mode=" + mode);
            if (started != null)
            {
                Thread.Sleep(2500);
                if (started.HasExited)
                {
                    Log("client exited early code=" + started.ExitCode);
                    ShowError("客户端启动后立即退出，模式 " + ModeLabel(mode) + " 未应用。");
                    return 5;
                }
            }
            return 0;
        }
        catch (Exception error)
        {
            Log("start failed: " + error);
            ShowError("启动客户端失败：\n" + error.Message);
            return 6;
        }
    }

    private static string NormalizeMode(string value)
    {
        string mode = (value ?? "").Trim().ToLowerInvariant();
        if (mode == "performance" || mode == "hibernate" || mode == "standard") return mode;
        return "standard";
    }

    private static string ModeLabel(string mode)
    {
        if (mode == "hibernate") return "休眠";
        if (mode == "performance") return "性能";
        return "标准";
    }

    private static bool IsElevated()
    {
        try
        {
            using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
                return new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
        }
        catch { return false; }
    }

    private static bool RelaunchElevated(string[] args)
    {
        try
        {
            StringBuilder command = new StringBuilder();
            for (int i = 0; i < args.Length; i++)
            {
                if (i > 0) command.Append(' ');
                command.Append(Quote(args[i]));
            }
            ProcessStartInfo start = new ProcessStartInfo(Application.ExecutablePath);
            start.UseShellExecute = true;
            start.Verb = "runas";
            start.Arguments = command.ToString();
            Process.Start(start);
            return true;
        }
        catch (Exception error)
        {
            Log("elevation cancelled/failed: " + error.Message);
            ShowError("切换「" + ModeLabel("hibernate") + "」需要管理员权限，提权未完成。\n" + error.Message);
            return false;
        }
    }

    private static string Quote(string value)
    {
        if (value == null) return "\"\"";
        return "\"" + value.Replace("\"", "\\\"") + "\"";
    }

    private static int FindRunning(string exe)
    {
        Process[] all = Process.GetProcessesByName(Path.GetFileNameWithoutExtension(ExeName));
        foreach (Process process in all)
        {
            try
            {
                string path = process.MainModule == null ? "" : process.MainModule.FileName;
                if (string.Equals(Path.GetFullPath(path), Path.GetFullPath(exe), StringComparison.OrdinalIgnoreCase))
                    return process.Id;
            }
            catch { /* access denied means it is not our instance */ }
            finally { process.Dispose(); }
        }
        return 0;
    }

    private static bool StopClient(string exe, int pid)
    {
        Process[] all = Process.GetProcessesByName(Path.GetFileNameWithoutExtension(ExeName));
        foreach (Process process in all)
        {
            try
            {
                string path = process.MainModule == null ? "" : process.MainModule.FileName;
                if (!string.Equals(Path.GetFullPath(path), Path.GetFullPath(exe), StringComparison.OrdinalIgnoreCase)) continue;
                process.CloseMainWindow();
            }
            catch { }
            finally { process.Dispose(); }
        }
        for (int i = 0; i < 40; i++)
        {
            if (FindRunning(exe) == 0) return true;
            Thread.Sleep(250);
        }
        foreach (Process process in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(ExeName)))
        {
            try
            {
                string path = process.MainModule == null ? "" : process.MainModule.FileName;
                if (string.Equals(Path.GetFullPath(path), Path.GetFullPath(exe), StringComparison.OrdinalIgnoreCase))
                    process.Kill();
            }
            catch { }
            finally { process.Dispose(); }
        }
        for (int i = 0; i < 20; i++)
        {
            if (FindRunning(exe) == 0) return true;
            Thread.Sleep(250);
        }
        return FindRunning(exe) == 0;
    }

    private static void ShowError(string message)
    {
        MessageBox.Show(message, "性能模式—启动器", MessageBoxButtons.OK, MessageBoxIcon.Warning);
    }

    private static void Log(string message)
    {
        try
        {
            string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "@deepseek-aidsh-desktop-updater");
            Directory.CreateDirectory(dir);
            File.AppendAllText(Path.Combine(dir, "launcher.log"),
                DateTime.Now.ToString("o") + " " + message + Environment.NewLine, Encoding.UTF8);
        }
        catch { /* logging must never block the mode request */ }
    }
}
