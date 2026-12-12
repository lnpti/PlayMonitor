// PlayMonitorService.exe -- serviço do Windows que mantém o PlayMonitor
// monitorando mesmo sem ninguém logado.
//
//   install   --name N --shared DIR --app EXE [--app-arg A]... --user-sid SID [--account system] [--result ARQ]
//   uninstall --name N --shared DIR [--result ARQ]
//   run       --name N --shared DIR        (chamado pelo Windows ao iniciar o serviço)
//   console   --shared DIR                 (teste: roda o mesmo vigia no terminal; Ctrl+C encerra)
//
// O que ele faz: sobe o "motor" (PlayMonitor.exe --service-engine) e o mantém
// vivo -- exceto quando há o app aberto por uma pessoa (arquivo gui.json
// fresco), que assume o monitoramento. Quando o app fecha ou a pessoa sai do
// Windows, o motor sobe de novo. Detalhes do acordo em service-mode.js.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace PlayMonitorSvc
{
    class Options
    {
        public string Command = "";
        public string Name = "PlayMonitorSvc";
        public string Shared = "";
        public string App = "";
        public List<string> AppArgs = new List<string>();
        public string UserSid = "";
        public string Account = "system";   // "localservice" não consegue iniciar o motor (testado); só "system" funciona
        public string Result = "";

        public static Options Parse(string[] args)
        {
            var o = new Options();
            if (args.Length > 0) o.Command = args[0].ToLowerInvariant();
            for (int i = 1; i < args.Length; i++)
            {
                string a = args[i];
                string v = i + 1 < args.Length ? args[i + 1] : "";
                switch (a)
                {
                    case "--name": o.Name = v; i++; break;
                    case "--shared": o.Shared = v; i++; break;
                    case "--app": o.App = v; i++; break;
                    case "--app-arg": o.AppArgs.Add(v); i++; break;
                    case "--user-sid": o.UserSid = v; i++; break;
                    case "--account": o.Account = v.ToLowerInvariant(); i++; break;
                    case "--result": o.Result = v; i++; break;
                }
            }
            if (o.Shared.Length == 0)
                o.Shared = Path.Combine(Environment.GetEnvironmentVariable("ProgramData") ?? @"C:\ProgramData", "PlayMonitor");
            return o;
        }
    }

    static class Program
    {
        static int Main(string[] args)
        {
            var o = Options.Parse(args);
            switch (o.Command)
            {
                case "install": return Installer.Install(o);
                case "uninstall": return Installer.Uninstall(o);
                case "run":
                    ServiceBase.Run(new Svc(o));
                    return 0;
                case "console":
                    return RunConsole(o);
                default:
                    Console.Error.WriteLine("uso: PlayMonitorService.exe install|uninstall|run|console ...");
                    return 2;
            }
        }

        static int RunConsole(Options o)
        {
            var w = new Watchdog(o.Shared, null, new List<string>());
            w.Start();
            var done = new ManualResetEvent(false);
            Console.CancelKeyPress += (s, e) => { e.Cancel = true; done.Set(); };
            Console.WriteLine("vigia rodando; Ctrl+C encerra");
            done.WaitOne();
            w.StopGraceful(20000);
            return 0;
        }
    }

    class Svc : ServiceBase
    {
        readonly Options opts;
        Watchdog dog;

        public Svc(Options o)
        {
            opts = o;
            ServiceName = o.Name;
            CanStop = true;
            CanShutdown = true;
        }

        protected override void OnStart(string[] args)
        {
            dog = new Watchdog(opts.Shared, null, new List<string>());
            dog.Start();
        }

        protected override void OnStop()
        {
            RequestAdditionalTime(25000);
            if (dog != null) dog.StopGraceful(20000);
        }

        protected override void OnShutdown()
        {
            if (dog != null) dog.StopGraceful(12000);
        }
    }

    /// <summary>Mantém o motor do PlayMonitor rodando quando (e só quando) ninguém está com o app aberto.</summary>
    class Watchdog
    {
        readonly string shared;
        readonly JavaScriptSerializer json = new JavaScriptSerializer();
        readonly object gate = new object();
        Thread thread;
        volatile bool stopping;
        Process engine;
        DateTime engineStarted = DateTime.MinValue;
        DateTime nextStart = DateTime.MinValue;
        DateTime wantStopSince = DateTime.MinValue;
        int quickCrashes;

        public Watchdog(string sharedDir, string unusedApp, List<string> unusedArgs) { shared = sharedDir; }

        string P(string name) { return Path.Combine(shared, name); }

        public void Log(string msg)
        {
            try
            {
                Directory.CreateDirectory(shared);
                string f = P("service.log");
                if (File.Exists(f) && new FileInfo(f).Length > 1024 * 1024)
                {
                    string old = f + ".old";
                    if (File.Exists(old)) File.Delete(old);
                    File.Move(f, old);
                }
                File.AppendAllText(f, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + msg + Environment.NewLine);
            }
            catch { }
        }

        Dictionary<string, object> ReadJson(string name)
        {
            try { return json.DeserializeObject(File.ReadAllText(P(name))) as Dictionary<string, object>; }
            catch { return null; }
        }

        static bool ProcessExists(int pid)
        {
            try { Process.GetProcessById(pid); return true; } catch { return false; }
        }

        // O app aberto por uma pessoa assina gui.json a cada 5 s; "vivo" = sinal recente e processo existente.
        bool GuiAlive()
        {
            var j = ReadJson("gui.json");
            if (j == null || !j.ContainsKey("pid") || !j.ContainsKey("ts")) return false;
            try
            {
                long ts = Convert.ToInt64(j["ts"]);
                int pid = Convert.ToInt32(j["pid"]);
                long now = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
                return now - ts < 30000 && ProcessExists(pid);
            }
            catch { return false; }
        }

        // O instalador do app cria pause.json: enquanto recente, o motor fica parado (senão ele trava a atualização).
        bool PauseActive()
        {
            try { return (DateTime.UtcNow - File.GetLastWriteTimeUtc(P("pause.json"))).TotalMinutes < 15; }
            catch { return false; }
        }

        public void Start()
        {
            try { File.Delete(P("engine.stop")); } catch { }
            thread = new Thread(Loop) { IsBackground = true, Name = "vigia" };
            thread.Start();
            Log("serviço iniciado");
        }

        void Loop()
        {
            while (!stopping)
            {
                try { Tick(); } catch (Exception e) { Log("erro no vigia: " + e.Message); }
                Thread.Sleep(2000);
            }
        }

        void Tick()
        {
            lock (gate)
            {
                var cfg = ReadJson("service.json");
                if (cfg == null) return;   // desinstalando
                string app = cfg.ContainsKey("appExe") ? Convert.ToString(cfg["appExe"]) : "";
                var appArgs = new List<string>();
                var raw = cfg.ContainsKey("appArgs") ? cfg["appArgs"] as System.Collections.IEnumerable : null;
                if (raw != null) foreach (var a in raw) appArgs.Add(Convert.ToString(a));

                if (engine != null && engine.HasExited)
                {
                    bool quick = (DateTime.UtcNow - engineStarted).TotalSeconds < 60;
                    Log("motor encerrou (código " + SafeExit(engine) + ")");
                    engine = null;
                    if (!GuiAlive() && !PauseActive() && quick) quickCrashes++; else if (!quick) quickCrashes = 0;
                    // Queda em sequência: espera mais a cada vez (3, 3, 10, 30, 60 s) em vez de ficar martelando.
                    int[] backoff = { 3, 3, 10, 30, 60 };
                    nextStart = DateTime.UtcNow.AddSeconds(quickCrashes <= 0 ? 3 : backoff[Math.Min(quickCrashes, backoff.Length - 1)]);
                }

                bool wantEngine = !GuiAlive() && !PauseActive() && !stopping;

                if (engine != null && !wantEngine)
                {
                    // O próprio motor sai sozinho ao ver o app aberto; aqui é só a rede de segurança.
                    if (wantStopSince == DateTime.MinValue) wantStopSince = DateTime.UtcNow;
                    if ((DateTime.UtcNow - wantStopSince).TotalSeconds > 25)
                    {
                        Log("motor não saiu a tempo; encerrando à força");
                        KillTree(engine);
                        wantStopSince = DateTime.MinValue;
                    }
                }
                else wantStopSince = DateTime.MinValue;

                if (engine == null && wantEngine && DateTime.UtcNow >= nextStart)
                {
                    if (string.IsNullOrEmpty(app) || !File.Exists(app))
                    {
                        Log("app não encontrado: " + app);
                        nextStart = DateTime.UtcNow.AddSeconds(60);
                        return;
                    }
                    StartEngine(app, appArgs);
                }
            }
        }

        static string SafeExit(Process p) { try { return p.ExitCode.ToString(); } catch { return "?"; } }

        void StartEngine(string app, List<string> appArgs)
        {
            var sb = new StringBuilder();
            foreach (var a in appArgs) sb.Append('"').Append(a.Replace("\"", "\\\"")).Append("\" ");
            sb.Append("--service-engine");
            var psi = new ProcessStartInfo
            {
                FileName = app,
                Arguments = sb.ToString(),
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                WorkingDirectory = Path.GetDirectoryName(app),
            };
            psi.EnvironmentVariables["PLAYMONITOR_SHARED_DIR"] = shared;
            psi.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
            psi.EnvironmentVariables["ELECTRON_ENABLE_LOGGING"] = "1";
            try
            {
                engine = Process.Start(psi);
                // O que o motor escreve na saída vai pro service.log (limitado), pra dar pra entender se ele cair ao subir.
                int lines = 0;
                DataReceivedEventHandler onLine = (sender, ev) =>
                {
                    if (string.IsNullOrWhiteSpace(ev.Data)) return;
                    if (Interlocked.Increment(ref lines) <= 60) Log("motor> " + (ev.Data.Length > 400 ? ev.Data.Substring(0, 400) : ev.Data));
                };
                engine.OutputDataReceived += onLine;
                engine.ErrorDataReceived += onLine;
                engine.BeginOutputReadLine();
                engine.BeginErrorReadLine();
                engineStarted = DateTime.UtcNow;
                Log("motor iniciado (pid " + engine.Id + ")");
            }
            catch (Exception e)
            {
                Log("não conseguiu iniciar o motor: " + e.Message);
                engine = null;
                quickCrashes++;
                nextStart = DateTime.UtcNow.AddSeconds(30);
            }
        }

        static void KillTree(Process p)
        {
            try
            {
                var k = Process.Start(new ProcessStartInfo("taskkill.exe", "/PID " + p.Id + " /T /F") { CreateNoWindow = true, UseShellExecute = false });
                if (k != null) k.WaitForExit(8000);
            }
            catch { }
        }

        /// <summary>Parada do serviço: pede ao motor que salve e saia; mata só se não obedecer.</summary>
        public void StopGraceful(int waitMs)
        {
            stopping = true;
            try { File.WriteAllText(P("engine.stop"), "stop"); } catch { }
            Process p;
            lock (gate) { p = engine; }
            if (p != null)
            {
                try { if (!p.WaitForExit(waitMs)) { Log("motor não saiu a tempo na parada; encerrando à força"); KillTree(p); } } catch { }
            }
            try { File.Delete(P("engine.stop")); } catch { }
            Log("serviço parado");
        }
    }

    static class Installer
    {
        static string R(Options o, string msg)
        {
            if (!string.IsNullOrEmpty(o.Result)) { try { File.WriteAllText(o.Result, msg); } catch { } }
            Console.WriteLine(msg);
            return msg;
        }

        static bool IsAdmin()
        {
            using (var id = WindowsIdentity.GetCurrent())
                return new WindowsPrincipal(id).IsInRole(WindowsBuiltInRole.Administrator);
        }

        static int Exec(string file, string args, out string output)
        {
            var psi = new ProcessStartInfo(file, args)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };
            using (var p = Process.Start(psi))
            {
                string so = p.StandardOutput.ReadToEnd();
                string se = p.StandardError.ReadToEnd();
                p.WaitForExit(60000);
                output = (so + se).Trim();
                return p.ExitCode;
            }
        }

        static string Q(string s) { return "\"" + s + "\""; }

        static bool ServiceExists(string name)
        {
            string o;
            return Exec("sc.exe", "query " + Q(name), out o) == 0;
        }

        static void WaitState(string name, string wanted, int ms)
        {
            var end = DateTime.UtcNow.AddMilliseconds(ms);
            while (DateTime.UtcNow < end)
            {
                string o;
                int rc = Exec("sc.exe", "query " + Q(name), out o);
                if (rc != 0) return;                         // não existe mais
                if (o.IndexOf(wanted, StringComparison.OrdinalIgnoreCase) >= 0) return;
                Thread.Sleep(500);
            }
        }

        static void RemoveService(string name)
        {
            string o;
            if (!ServiceExists(name)) return;
            Exec("sc.exe", "stop " + Q(name), out o);
            WaitState(name, "STOPPED", 40000);
            Exec("sc.exe", "delete " + Q(name), out o);
            for (int i = 0; i < 20 && ServiceExists(name); i++) Thread.Sleep(500);
        }

        public static int Install(Options o)
        {
            try
            {
                if (!IsAdmin()) { R(o, "ERRO: precisa de permissão de administrador."); return 5; }
                if (string.IsNullOrEmpty(o.App) || !File.Exists(o.App)) { R(o, "ERRO: app não encontrado: " + o.App); return 2; }
                string output;

                // Reinstalar: tira o anterior (e deixa o motor sair com calma).
                RemoveService(o.Name);

                string self = Process.GetCurrentProcess().MainModule.FileName;
                Directory.CreateDirectory(o.Shared);
                string bin = Path.Combine(o.Shared, "bin");
                Directory.CreateDirectory(bin);

                // Pasta comum: administradores, o serviço e só a pessoa que instalou. A pasta do programa: só administradores gravam.
                string sid = string.IsNullOrEmpty(o.UserSid) ? "" : "*" + o.UserSid + ":(OI)(CI)M ";
                Exec("icacls.exe", Q(o.Shared) + " /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F *S-1-5-19:(OI)(CI)M " + sid, out output);
                Exec("icacls.exe", Q(o.Shared + "\\*") + " /reset /T /C", out output);
                Exec("icacls.exe", Q(bin) + " /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F *S-1-5-19:(OI)(CI)RX", out output);

                string binExe = Path.Combine(bin, "PlayMonitorService.exe");
                File.Copy(self, binExe, true);

                // A conta "serviço local" precisa ler o app (que fica na pasta da pessoa). Só leitura/execução.
                string appDir = Path.GetDirectoryName(o.App);
                if (o.Account != "system")
                {
                    Exec("icacls.exe", Q(appDir) + " /grant *S-1-5-19:(OI)(CI)RX", out output);
                    foreach (var a in o.AppArgs)
                        if (Directory.Exists(a)) Exec("icacls.exe", Q(a) + " /grant *S-1-5-19:(OI)(CI)RX", out output);   // modo de desenvolvimento: pasta do código
                }

                var cfg = new Dictionary<string, object>();
                cfg["serviceName"] = o.Name;
                cfg["appExe"] = o.App;
                cfg["appArgs"] = o.AppArgs;
                cfg["account"] = o.Account;
                cfg["installedAt"] = DateTime.UtcNow.ToString("o");
                File.WriteAllText(Path.Combine(o.Shared, "service.json"), new JavaScriptSerializer().Serialize(cfg));
                // service.json recém-criado herda a ACL da pasta (já ajustada acima).

                string binPath = Q(binExe) + " run --name " + Q(o.Name) + " --shared " + Q(o.Shared);
                string account = o.Account == "system" ? "LocalSystem" : "NT AUTHORITY\\LocalService";
                int rc = Exec("sc.exe", "create " + Q(o.Name) + " binPath= " + Q(binPath.Replace("\"", "\\\"")) + " start= auto obj= " + Q(account) + " DisplayName= " + Q("PlayMonitor (monitoramento em segundo plano)"), out output);
                if (rc != 0) { R(o, "ERRO: sc create falhou: " + output); return rc; }
                Exec("sc.exe", "description " + Q(o.Name) + " " + Q("Mantém o PlayMonitor monitorando e enviando alertas mesmo sem ninguém logado no Windows."), out output);
                Exec("sc.exe", "failure " + Q(o.Name) + " reset= 86400 actions= restart/5000/restart/5000/restart/30000", out output);

                // Regras de firewall (entrada) pro acesso pelo celular funcionar com o serviço, que não mostra o aviso do Windows.
                string rule = "PlayMonitor (" + o.Name + ")";
                Exec("netsh.exe", "advfirewall firewall delete rule name=" + Q(rule), out output);
                Exec("netsh.exe", "advfirewall firewall add rule name=" + Q(rule) + " dir=in action=allow program=" + Q(o.App) + " enable=yes profile=private,domain protocol=TCP", out output);

                rc = Exec("sc.exe", "start " + Q(o.Name), out output);
                if (rc != 0) { R(o, "ERRO: o serviço foi criado mas não iniciou: " + output); return rc; }
                R(o, "OK");
                return 0;
            }
            catch (Exception e) { R(o, "ERRO: " + e.Message); return 1; }
        }

        public static int Uninstall(Options o)
        {
            try
            {
                if (!IsAdmin()) { R(o, "ERRO: precisa de permissão de administrador."); return 5; }
                string output;
                // Lê onde o app está pra devolver as permissões que demos ao serviço.
                string cfgFile = Path.Combine(o.Shared, "service.json");
                var toRevoke = new List<string>();
                try
                {
                    var cfg = new JavaScriptSerializer().DeserializeObject(File.ReadAllText(cfgFile)) as Dictionary<string, object>;
                    if (cfg != null && cfg.ContainsKey("appExe")) toRevoke.Add(Path.GetDirectoryName(Convert.ToString(cfg["appExe"])));
                    var raw = cfg != null && cfg.ContainsKey("appArgs") ? cfg["appArgs"] as System.Collections.IEnumerable : null;
                    if (raw != null) foreach (var a in raw) if (Directory.Exists(Convert.ToString(a))) toRevoke.Add(Convert.ToString(a));
                }
                catch { }
                // O motor sai com calma antes de parar o serviço.
                RemoveService(o.Name);
                foreach (var d in toRevoke) Exec("icacls.exe", Q(d) + " /remove:g *S-1-5-19", out output);
                Exec("netsh.exe", "advfirewall firewall delete rule name=" + Q("PlayMonitor (" + o.Name + ")"), out output);
                // Apaga a pasta comum (tem cópia da configuração com senhas em texto puro).
                for (int i = 0; i < 10; i++)
                {
                    try { if (Directory.Exists(o.Shared)) Directory.Delete(o.Shared, true); break; }
                    catch { Thread.Sleep(1000); }
                }
                R(o, Directory.Exists(o.Shared) ? "ERRO: o serviço foi removido, mas a pasta " + o.Shared + " não pôde ser apagada." : "OK");
                return Directory.Exists(o.Shared) ? 1 : 0;
            }
            catch (Exception e) { R(o, "ERRO: " + e.Message); return 1; }
        }
    }
}
