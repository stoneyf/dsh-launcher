// DSH 启动器 —— 无控制台启动入口
// 编译: csc /nologo /target:winexe /optimize /codepage:65001 /win32icon:launcher.ico
//        /r:System.IO.Compression.FileSystem.dll /out:dsh-launcher.exe launcher.cs
//
// 行为（5.4.38 起）：
//   1. 检查 runtime\node\node.exe；缺失则**自动下载便携版 Node**（nodejs.org → npmmirror 兜底，
//      走配置/环境里的代理），解压到 runtime\node。全部落在启动器目录内，不写 C 盘。
//   2. 有 Electron 运行时 → 拉起桌面窗口；否则用内置 Node 跑 `server\main.mjs --browser`。
//   3. 首次启动缺 Harness 时，界面里的「安装向导」负责装（本程序只保证 Node 可用）。
using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Windows.Forms;

static class DshLauncher
{
    const string NodeVersion = "v24.22.2";

    [STAThread]
    static int Main(string[] args)
    {
        string root = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\', '/');
        string electron = Path.Combine(root, "runtime", "electron", "dist", "electron.exe");
        string electronApp = Path.Combine(root, "electron");
        string node = Path.Combine(root, "runtime", "node", "node.exe");
        string server = Path.Combine(root, "server", "main.mjs");

        bool isBrowser = Array.IndexOf(args, "--browser") >= 0;
        bool bootstrapOnly = Array.IndexOf(args, "--bootstrap-only") >= 0;
        string forward = string.Join(" ", args);
        string forwardNode = string.Join(" ", Array.FindAll(args, a => a != "--browser"));

        // 诊断入口：只装 Node（写 logs\bootstrap.log 并退出），便于在无界面环境验证
        if (bootstrapOnly)
        {
            string msg = EnsureNode(root);
            try
            {
                Directory.CreateDirectory(Path.Combine(root, "logs"));
                File.AppendAllText(Path.Combine(root, "logs", "bootstrap.log"),
                    DateTime.Now.ToString("s") + " bootstrap-only: " + (msg == null ? "OK" : "FAIL " + msg) + Environment.NewLine);
            }
            catch { }
            return msg == null ? 0 : 1;
        }


        // 1) Node 运行时（启动器的硬依赖，缺了就自动装）
        if (!File.Exists(node))
        {
            string err = EnsureNode(root);
            if (err != null)
            {
                MessageBox.Show(
                    "首次运行需要下载 Node 运行时（约 30MB），但自动安装失败：\n\n" + err +
                    "\n\n可以手动下载后解压到：\n" + Path.Combine(root, "runtime", "node") +
                    "\n下载地址：https://nodejs.org/dist/" + NodeVersion + "/node-" + NodeVersion + "-win-x64.zip",
                    "DSH 启动器");
                return 1;
            }
        }

        ProcessStartInfo psi = null;
        if (!isBrowser && File.Exists(electron) && Directory.Exists(electronApp))
        {
            psi = new ProcessStartInfo();
            psi.FileName = electron;
            psi.Arguments = "electron" + (forward.Length > 0 ? " " + forward : "");
            psi.WorkingDirectory = root;
        }
        else if (File.Exists(node) && File.Exists(server))
        {
            psi = new ProcessStartInfo();
            psi.FileName = node;
            psi.Arguments = "\"" + server + "\" --browser" + (forwardNode.Length > 0 ? " " + forwardNode : "");
            psi.WorkingDirectory = root;
        }
        else
        {
            MessageBox.Show(
                "缺少必要组件，请检查 DSH 启动器是否完整解压。\n(未找到 server\\main.mjs)",
                "DSH 启动器");
            return 1;
        }

        try
        {
            Process p = new Process();
            p.StartInfo = psi;
            p.Start();
            p.WaitForExit();
            return p.ExitCode;
        }
        catch (Exception ex)
        {
            MessageBox.Show("启动失败：" + ex.Message, "DSH 启动器");
            return 1;
        }
    }

    /// <summary>确保 runtime\node 可用：下载 + 解压 + 验证。返回 null 表示成功，否则为错误说明。</summary>
    static void LogLine(string root, string line)
    {
        try
        {
            Directory.CreateDirectory(Path.Combine(root, "logs"));
            File.AppendAllText(Path.Combine(root, "logs", "bootstrap.log"), DateTime.Now.ToString("HH:mm:ss") + " " + line + Environment.NewLine);
        }
        catch { }
    }

    static string EnsureNode(string root)
    {
        string runtimeDir = Path.Combine(root, "runtime", "node");
        string zip = Path.Combine(root, "runtime", "node-download.zip");
        try
        {
            Directory.CreateDirectory(Path.Combine(root, "runtime"));
            ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;

            string[] urls = new string[]
            {
                // 国内镜像优先（实测 0.5s 响应，nodejs.org 常被墙 10s+ 超时）
                "https://npmmirror.com/mirrors/node/" + NodeVersion + "/node-" + NodeVersion + "-win-x64.zip",
                "https://nodejs.org/dist/" + NodeVersion + "/node-" + NodeVersion + "-win-x64.zip",
            };

            string lastError = "没有可用的下载源";
            bool ok = false;
            foreach (string url in urls)
            {
                try
                {
                    if (File.Exists(zip)) File.Delete(zip);
                    LogLine(root, "try " + url);
                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
                    req.UserAgent = "dsh-launcher";
                    req.Timeout = 15000;              // 连接超时
                    req.ReadWriteTimeout = 120000;    // 单次读超时（大文件）
                    req.AllowAutoRedirect = true;
                    string proxy = Environment.GetEnvironmentVariable("DOWNLOAD_PROXY");
                    if (string.IsNullOrEmpty(proxy)) proxy = Environment.GetEnvironmentVariable("HTTPS_PROXY");
                    if (!string.IsNullOrEmpty(proxy))
                    {
                        req.Proxy = new WebProxy(proxy);
                    }
                    else
                    {
                        req.Proxy = new WebProxy();   // 不走系统代理：国内直连镜像更快，也不受代理软件状态影响
                    }
                    using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                    using (Stream input = resp.GetResponseStream())
                    using (FileStream output = File.Create(zip))
                    {
                        input.CopyTo(output);
                    }
                    if (new FileInfo(zip).Length < 5 * 1024 * 1024) throw new IOException("下载内容过小，疑似错误页");
                    ok = true;
                    LogLine(root, "downloaded " + (new FileInfo(zip).Length / 1048576).ToString("0.0") + " MB");
                    break;
                }
                catch (Exception ex)
                {
                    lastError = ex.Message;
                    LogLine(root, "fail " + ex.GetType().Name + ": " + ex.Message);
                }
            }
            if (!ok) return lastError;

            // 解压到临时目录（zip 内是 node-vX-win-x64/…，需要剥一层）
            string staging = Path.Combine(root, "runtime", "_node_staging");
            if (Directory.Exists(staging)) Directory.Delete(staging, true);
            Directory.CreateDirectory(staging);
            ZipFile.ExtractToDirectory(zip, staging);
            string[] tops = Directory.GetDirectories(staging);
            string inner = tops.Length == 1 ? tops[0] : staging;
            if (Directory.Exists(runtimeDir)) Directory.Delete(runtimeDir, true);
            Directory.Move(inner, runtimeDir);

            try { Directory.Delete(staging, true); } catch { }
            try { File.Delete(zip); } catch { }

            string nodeExe = Path.Combine(runtimeDir, "node.exe");
            if (!File.Exists(nodeExe)) return "解压后没有 node.exe";

            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = nodeExe;
            psi.Arguments = "--version";
            psi.WorkingDirectory = runtimeDir;
            psi.UseShellExecute = false;
            psi.RedirectStandardOutput = true;
            psi.CreateNoWindow = true;
            using (Process p = Process.Start(psi))
            {
                string ver = p.StandardOutput.ReadToEnd();
                p.WaitForExit(15000);
                if (p.ExitCode != 0 || string.IsNullOrWhiteSpace(ver)) return "node.exe 自检失败";
            }
            return null;
        }
        catch (Exception ex)
        {
            return ex.Message;
        }
    }
}
