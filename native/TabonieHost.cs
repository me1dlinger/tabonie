// ---------------------------------------------------------------------------
// tabonie 本地宿主
//
// 职责：扩展把当前标签页导航到内置「舞台页」后，舞台页持续上报内容区的屏幕矩形
// （DIP 单位）。本进程据此创建一个无边框、不进任务栏、不抢焦点的覆盖窗口，
// 内嵌 Trident（WebBrowser 控件，即 IE 内核），精确盖在浏览器内容区之上，
// 形成「IE 运行在浏览器标签页里」的效果。
//
// 通信走 Chrome Native Messaging：stdin / stdout 各是一条「4 字节小端长度 +
// UTF-8 JSON」的帧管道。管道断开（浏览器关闭会话或退出）意味着我们失去了
// 存在意义，必须立即退出，不留孤儿进程。
//
// 编译：同目录 build.ps1（csc /target:winexe，引用 System.Web.Extensions.dll，
// 嵌入 app.manifest 声明 PerMonitorV2 DPI 感知）。
// 目标运行时：.NET Framework 4.x；渲染依赖系统自带的 IE11（Trident）组件。
// ---------------------------------------------------------------------------

using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

// 程序集信息：发版时只改这几行。
// 宿主没有自带版本号时 exe 属性里显示 0.0.0.0，用户无法确认装的是哪一版。
[assembly: System.Reflection.AssemblyTitle("tabonie host")]
[assembly: System.Reflection.AssemblyProduct("tabonie")]
[assembly: System.Reflection.AssemblyDescription("tabonie 本地服务：在浏览器内容区覆盖 IE 内核窗口")]
[assembly: System.Reflection.AssemblyVersion("1.1.0.0")]
[assembly: System.Reflection.AssemblyFileVersion("1.1.0.0")]

namespace Tabonie
{
    internal static class Program
    {
        [STAThread]
        private static void Main()
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            // 文档模式自愈：必须在第一次导航发生前完成注册（见 BrowserEmulation 说明）。
            BrowserEmulation.EnsureRegistered();

            // 隐形 owner 窗体：一个永不显示的顶层窗口，唯一作用是给覆盖窗口「当爹」。
            // 被 owner 的顶层窗口天然不进任务栏（这是 shell 的行为，不依赖窗口扩展样式）。
            // 覆盖窗口同时还设置 ShowInTaskbar=false（叠加 WS_EX_TOOLWINDOW，任务栏与
            // Alt-Tab 都不出现），两个手法互为保险：即使未来某个 Windows 版本改变
            // 其中一种行为，也不会冒出任务栏图标。
            Form owner = new Form();
            owner.ShowInTaskbar = false;
            owner.FormBorderStyle = FormBorderStyle.None;
            owner.StartPosition = FormStartPosition.Manual;
            owner.Size = new Size(1, 1);
            owner.Location = new Point(-32000, -32000);
            IntPtr ownerHandle = owner.Handle; // 触发句柄创建，但不显示窗口

            Messenger messenger = new Messenger();

            // 覆盖窗口可以有多个：一个 IE 模式的标签页对应一个会话、一个覆盖窗口。
            // 所有窗口共用同一个隐形 owner 与同一个 Z 序定时器。
            HostWindows windows = new HostWindows(messenger, owner);

            // 读线程与 UI 线程分离：stdin 的读取是阻塞操作，绝不能发生在 UI 线程上，
            // 否则窗口移动、IE 渲染期间整个消息循环会被卡死。
            messenger.Start(delegate(Dictionary<string, object> message)
            {
                try
                {
                    windows.Post(delegate { windows.Dispatch(message); });
                }
                catch (InvalidOperationException)
                {
                    // 消息泵已退出（正在关机），这条消息直接丢弃
                }
            });

            // 与扩展的硬约定：宿主就绪后的第一件事是上报 ready
            messenger.SendEvent(Messenger.EVENT_READY);

            // 不带主窗体的消息循环：所有覆盖窗口都在本线程的句柄表里，
            // 消息泵会照常分发，直到全部会话关闭 / 管道断开触发 ExitThread。
            Application.Run();

            windows.Dispose();
            owner.Dispose();
            // WebBrowser 的 COM 组件可能持有非后台线程，正常返回会让进程多活几秒
            // 甚至挂住。契约要求「close / 管道断开 → 进程立即消失」，这里硬退出。
            Environment.Exit(0);
        }
    }

    /// <summary>
    /// Native Messaging 的帧封装：后台读线程 + 线程安全写出。
    /// 事件名与扩展侧 HOST_EVENT 常量一一对应。
    /// </summary>
    internal sealed class Messenger
    {
        public const string EVENT_READY = "ready";
        public const string EVENT_PONG = "pong";
        public const string EVENT_ERROR = "error";
        public const string EVENT_EXIT = "exit";
        public const string EVENT_CLICK = "click";
        public const string EVENT_TITLE = "title";
        public const string EVENT_POPUP = "popup";
        public const string EVENT_CLOSED = "closed";

        // 正常报文只有几十字节。超过这个尺寸只可能是管道数据错位，
        // 此时退出比继续解析损坏的流更安全。
        private const int MaxFrameBytes = 64 * 1024;

        private static readonly object WriteLock = new object();
        private readonly JavaScriptSerializer _serializer = new JavaScriptSerializer();
        private Stream _stdin;
        private Stream _stdout;
        private volatile bool _closing;

        /// <summary>启动 stdin 读线程。onMessage 在读线程上被调用，不碰窗口。</summary>
        public void Start(Action<Dictionary<string, object>> onMessage)
        {
            _stdin = Console.OpenStandardInput();
            _stdout = Console.OpenStandardOutput();
            Thread reader = new Thread(ReadLoop);
            reader.IsBackground = true;
            reader.Start(onMessage);
        }

        private void ReadLoop(object state)
        {
            Action<Dictionary<string, object>> onMessage =
                (Action<Dictionary<string, object>>)state;
            byte[] header = new byte[4];
            try
            {
                while (ReadFully(_stdin, header))
                {
                    int length = BitConverter.ToInt32(header, 0);
                    if (length <= 0 || length > MaxFrameBytes)
                    {
                        break;
                    }
                    byte[] payload = new byte[length];
                    if (!ReadFully(_stdin, payload))
                    {
                        break;
                    }

                    Dictionary<string, object> message = null;
                    try
                    {
                        message = _serializer.Deserialize<Dictionary<string, object>>(
                            Encoding.UTF8.GetString(payload));
                    }
                    catch (Exception ex)
                    {
                        // 单条坏报文不应终止整条连接，报告后继续读
                        SendError("消息解析失败：" + ex.Message);
                    }
                    if (message != null)
                    {
                        try
                        {
                            onMessage(message);
                        }
                        catch (Exception ex)
                        {
                            SendError("消息处理失败：" + ex.Message);
                        }
                    }                }
            }
            catch (Exception)
            {
                // 管道异常与 EOF 同等对待
            }
            // stdin 关闭 = 浏览器侧断开了连接。此时向 stdout 写任何东西都可能
            // 阻塞在死管道上，因此不走优雅退出，直接结束进程。
            Environment.Exit(0);
        }

        private static bool ReadFully(Stream stream, byte[] buffer)
        {
            int offset = 0;
            while (offset < buffer.Length)
            {
                int read = stream.Read(buffer, offset, buffer.Length - offset);
                if (read <= 0)
                {
                    return false;
                }
                offset += read;
            }
            return true;
        }

        public void SendEvent(string name, string id = null)
        {
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["event"] = name;
            if (!string.IsNullOrEmpty(id))
            {
                payload["id"] = id;
            }
            Send(payload);
        }

        public void SendError(string message)
        {
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["event"] = EVENT_ERROR;
            payload["message"] = message;
            Send(payload);
        }

        public void SendTitle(string title, string id)
        {
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["event"] = EVENT_TITLE;
            payload["id"] = id;
            payload["title"] = title;
            Send(payload);
        }

        /// <summary>IE 内页面要求打开新窗口：把目标地址交给扩展去开标签页。</summary>
        public void SendPopup(string id, string url)
        {
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["event"] = EVENT_POPUP;
            payload["id"] = id;
            payload["url"] = url ?? string.Empty;
            Send(payload);
        }

        /// <summary>该会话的覆盖窗口已销毁。</summary>
        public void SendClosed(string id)
        {
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["event"] = EVENT_CLOSED;
            payload["id"] = id;
            Send(payload);
        }

        /// <summary>线程安全地写一帧。写失败说明管道已死，立即退出。</summary>
        public void Send(Dictionary<string, object> payload)
        {
            if (_closing)
            {
                return;
            }
            lock (WriteLock)
            {
                try
                {
                    byte[] body = Encoding.UTF8.GetBytes(_serializer.Serialize(payload));
                    _stdout.Write(BitConverter.GetBytes(body.Length), 0, 4);
                    _stdout.Write(body, 0, body.Length);
                    _stdout.Flush();
                }
                catch (Exception)
                {
                    _closing = true;
                    Environment.Exit(0);
                }
            }
        }
    }

    /// <summary>
    /// 极简诊断日志：宿主没有控制台，出问题时只能写文件。
    /// 仅记录异常路径，正常流程不产生任何 IO。
    /// </summary>
    internal static class Diag
    {
        private static readonly object Gate = new object();

        public static void Write(string message)
        {
            try
            {
                lock (Gate)
                {
                    string file = Path.Combine(Path.GetTempPath(), "tabonie-host.log");
                    File.AppendAllText(
                        file,
                        DateTime.Now.ToString("HH:mm:ss.fff") + "  " + message + Environment.NewLine,
                        Encoding.UTF8);
                }
            }
            catch (Exception)
            {
                // 诊断失败绝不能影响主流程
            }
        }
    }

    /// <summary>
    /// 多窗口容器：会话 id → 覆盖窗口。
    ///
    /// 一个 IE 模式的标签页对应一个会话，一个会话对应一个覆盖窗口；
    /// 所有窗口共用同一个隐形 owner（都不进任务栏）与同一个 Z 序定时器
    /// （避免每个窗口各起一个定时器互相打架）。
    /// </summary>
    internal sealed class HostWindows : IDisposable
    {
        private readonly Messenger _messenger;
        private readonly Form _owner;
        private readonly Dictionary<string, OverlayForm> _windows = new Dictionary<string, OverlayForm>();
        private readonly System.Windows.Forms.Timer _zTimer;
        private Win32.WinEventProc _foregroundHookProc;
        private IntPtr _foregroundHook;
        private bool _restoring;

        public HostWindows(Messenger messenger, Form owner)
        {
            _messenger = messenger;
            _owner = owner;

            // 周期性维护 Z 序：用户点击浏览器窗口会把浏览器主窗口提到覆盖层之上，
            // 而扩展只在矩形变化时才发 bounds，纯消息驱动覆盖不了这种场景。
            _zTimer = new System.Windows.Forms.Timer();
            _zTimer.Interval = 250;
            _zTimer.Tick += delegate { RestoreZOrderAll(); };
            _zTimer.Start();

            // 前台窗口变化时立刻纠正 Z 序。
            // 只靠 250ms 定时器的话，浏览器被激活后的那段时间里，覆盖层会短暂落到
            // 浏览器下面，用户看到的就是「点一下白屏闪一下」。挂系统事件把纠正提前到
            // 同一条消息循环里，闪烁基本不可见。
            _foregroundHookProc = delegate { RestoreZOrderAll(); };
            _foregroundHook = Win32.SetWinEventHook(
                Win32.EVENT_SYSTEM_FOREGROUND,
                Win32.EVENT_SYSTEM_FOREGROUND,
                IntPtr.Zero,
                _foregroundHookProc,
                0,
                0,
                Win32.WINEVENT_OUTOFCONTEXT);
        }

        /// <summary>对全部覆盖窗口重新贴回「浏览器之上、浏览器弹层之下」。</summary>
        private void RestoreZOrderAll()
        {
            // WinEvent 回调可能在嵌套消息循环里再次进入，简单重入保护即可
            if (_restoring)
            {
                return;
            }
            _restoring = true;
            try
            {
                OverlayForm[] snapshot = new OverlayForm[_windows.Count];
                _windows.Values.CopyTo(snapshot, 0);
                for (int i = 0; i < snapshot.Length; i++)
                {
                    try
                    {
                        snapshot[i].MaintainZOrder();
                    }
                    catch (Exception)
                    {
                        // 单个窗口的 Z 序维护失败不影响其它窗口
                    }
                }
            }
            finally
            {
                _restoring = false;
            }
        }

        /// <summary>把动作投递到 UI 线程执行。</summary>
        public void Post(MethodInvoker action)
        {
            _owner.BeginInvoke(action);
        }

        /// <summary>按报文分发指令（UI 线程）。任何异常都收敛为一条 error 上报，
        /// 绝不让单条报文打断整个消息循环。</summary>
        public void Dispatch(Dictionary<string, object> message)
        {
            try
            {
                DispatchCore(message);
            }
            catch (Exception ex)
            {
                _messenger.SendError(ex.Message);
            }
        }

        private void DispatchCore(Dictionary<string, object> message)
        {
            if (message == null)
            {
                return;
            }
            string cmd = GetString(message, "cmd");
            if (string.IsNullOrEmpty(cmd))
            {
                return;
            }

            // ping 是全局指令，不带会话 id
            if (cmd == "ping")
            {
                _messenger.SendEvent(Messenger.EVENT_PONG);
                return;
            }

            string id = GetString(message, "id");

            if (cmd == "close")
            {
                // 不带 id 表示关闭全部（浏览器整体退出时的兜底）
                if (string.IsNullOrEmpty(id))
                {
                    CloseAll();
                }
                else
                {
                    CloseOne(id);
                }
                return;
            }

            if (string.IsNullOrEmpty(id))
            {
                _messenger.SendError(cmd + " 指令缺少会话 id");
                return;
            }

            OverlayForm window;
            bool alive = _windows.TryGetValue(id, out window) && !window.IsDisposed;
            if (!alive)
            {
                // 只有 open 允许新建窗口：会话销毁之后迟到的
                // bounds / visible / reload 一律丢弃，
                // 否则会凭空复活一个从未导航过的孤儿窗口。
                if (cmd != "open")
                {
                    return;
                }
                window = CreateWindow(id);
            }
            window.HandleCommand(message);
        }

        private OverlayForm CreateWindow(string id)
        {
            // 窗口被系统销毁（而非宿主主动关闭）时的上报回调：
            // OnHandleDestroyed 只做投递，判定延后到下一个消息循环。
            OverlayForm window = new OverlayForm(_messenger, id, delegate(OverlayForm dead)
            {
                Post(delegate { OnExternalDestroyPosted(dead); });
            });
            // 用原始 SetWindowLong 设置 owner，而不用 WinForms 的 Form.Owner：
            // Form.Owner 会在托管层再维护一份父子关系，与本工程手动管理 Z 序的手法
            // 混用，可能在句柄重建时出现两边状态不一致；直接写 GWLP_HWNDPARENT 最可预测。
            Win32.SetWindowOwner(window.Handle, _owner.Handle);
            _windows[id] = window;
            return window;
        }

        /// <summary>覆盖窗口在没有走宿主关闭流程的情况下被系统销毁
        /// （用户 / 系统关闭）。只收敛这一个会话；进程不主动退出：
        /// 管道还在扩展手里，下一步由扩展决定。</summary>
        private void OnExternalDestroyPosted(OverlayForm window)
        {
            if (window.HostClosing || window.IsHandleCreated)
            {
                // 句柄重建完成（WinForms 的 RecreateHandle 会立刻补发
                // OnHandleCreated）：不是真销毁，不误报 closed。
                return;
            }
            OverlayForm mapped;
            if (_windows.TryGetValue(window.SessionId, out mapped) && mapped == window)
            {
                _windows.Remove(window.SessionId);
            }
            try
            {
                window.Dispose();
            }
            catch (Exception)
            {
                // 句柄已被系统销毁，托管清理失败不再放大
            }
            _messenger.SendClosed(window.SessionId);
        }

        private void CloseOne(string id)
        {
            OverlayForm window;
            if (_windows.TryGetValue(id, out window))
            {
                _windows.Remove(id);
                window.CloseAndDispose();
            }
            // 无论是否存在都要回执，让扩展侧可以收敛状态
            _messenger.SendClosed(id);
            if (_windows.Count == 0)
            {
                // 最后一个会话也结束了：先告知再退出，让后台能即时收敛状态
                _messenger.SendEvent(Messenger.EVENT_EXIT);
                _zTimer.Stop();
                Application.ExitThread();
            }
        }

        private void CloseAll()
        {
            string[] ids = new string[_windows.Count];
            _windows.Keys.CopyTo(ids, 0);
            OverlayForm[] forms = new OverlayForm[_windows.Count];
            _windows.Values.CopyTo(forms, 0);
            _windows.Clear();

            // 先销毁再回执：进程马上退出，回执只是让扩展侧立刻收敛状态
            for (int i = 0; i < forms.Length; i++)
            {
                try
                {
                    forms[i].CloseAndDispose();
                }
                catch (Exception)
                {
                    // 退出路径上单个窗口清理失败不影响其它窗口
                }
            }
            for (int i = 0; i < ids.Length; i++)
            {
                _messenger.SendClosed(ids[i]);
            }
            // 先告知再退出，让后台能即时收敛会话状态
            _messenger.SendEvent(Messenger.EVENT_EXIT);
            _zTimer.Stop();
            Application.ExitThread();
        }

        public void Dispose()
        {
            if (_zTimer != null)
            {
                _zTimer.Stop();
                _zTimer.Dispose();
            }
            if (_foregroundHook != IntPtr.Zero)
            {
                try
                {
                    Win32.UnhookWinEvent(_foregroundHook);
                }
                catch (Exception)
                {
                    // 退出路径上的解挂失败无需上报
                }
                _foregroundHook = IntPtr.Zero;
            }
            foreach (OverlayForm window in _windows.Values)
            {
                try
                {
                    window.CloseAndDispose();
                }
                catch (Exception)
                {
                    // 退出路径上的清理失败无需上报
                }
            }
            _windows.Clear();
        }

        private static string GetString(Dictionary<string, object> map, string key)
        {
            object value;
            if (map == null || !map.TryGetValue(key, out value) || value == null)
            {
                return null;
            }
            return Convert.ToString(value);
        }
    }

    // ---------------------------------------------------------------------
    // IE 新窗口事件（DWebBrowserEvents2::NewWindow3）
    //
    // WinForms 的 WebBrowser.NewWindow 只能取消、拿不到目标地址，而企业系统的菜单
    // 几乎全靠 target=_blank / window.open。这里直接挂 COM 事件接收器取 bstrUrl，
    // 再交给扩展去开标签页，从而保留浏览器标签页的交互习惯。
    // ---------------------------------------------------------------------

    [ComImport, Guid("34A715A0-6587-11D0-924A-0020AFC7AC4D"),
     InterfaceType(ComInterfaceType.InterfaceIsIDispatch)]
    internal interface DWebBrowserEvents2
    {
        [DispId(273)]
        void NewWindow3(
            [MarshalAs(UnmanagedType.IDispatch)] ref object ppDisp,
            [MarshalAs(UnmanagedType.VariantBool)] ref bool cancel,
            int dwFlags,
            string bstrUrlContext,
            string bstrUrl);
    }

    [ComImport, Guid("B196B284-BAB4-101A-B69C-00AA00341D07"),
     InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IConnectionPointContainer
    {
        void EnumConnectionPoints(out IntPtr ppEnum);
        void FindConnectionPoint(ref Guid riid, out IConnectionPoint ppCP);
    }

    [ComImport, Guid("B196B286-BAB4-101A-B69C-00AA00341D07"),
     InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IConnectionPoint
    {
        void GetConnectionInterface(out Guid pIID);
        void GetConnectionPointContainer(out IConnectionPointContainer ppCPC);
        void Advise([MarshalAs(UnmanagedType.Interface)] object pUnkSink, out int pdwCookie);
        void Unadvise(int dwCookie);
        void EnumConnections(out IntPtr ppEnum);
    }

    /// <summary>
    /// NewWindow3 的接收器。持有窗口的弱引用，避免 COM 端把窗口钉住无法释放。
    /// </summary>
    [ComVisible(true)]
    [ClassInterface(ClassInterfaceType.None)]
    internal sealed class NewWindowSink : DWebBrowserEvents2
    {
        private readonly WeakReference _owner;

        public NewWindowSink(OverlayForm owner)
        {
            _owner = new WeakReference(owner);
        }

        public void NewWindow3(
            ref object ppDisp, ref bool cancel, int dwFlags, string bstrUrlContext, string bstrUrl)
        {
            // 一律取消 IE 自己开窗口：那会脱离覆盖层，变成一个裸露的系统 IE 窗口
            cancel = true;
            OverlayForm owner = _owner.Target as OverlayForm;
            if (owner != null)
            {
                owner.OnExternalPopup(bstrUrl);
            }
        }
    }

    /// <summary>
    /// 覆盖窗口：无边框、无标题栏、不进任务栏、不抢焦点的 Trident 容器。
    /// 定位完全由扩展下发的矩形驱动，WinForms 自身的布局与缩放全部禁用。
    /// </summary>
    internal sealed class OverlayForm : Form
    {
        private readonly Messenger _messenger;
        private readonly ContentClickFilter _clickFilter;
        // 文档模式变化时需要重建控件，因此不能声明为 readonly
        private WebBrowser _browser;
        // 当前生效的 FEATURE_BROWSER_EMULATION 值：只有它变化才重建控件
        private int _emulation = BrowserEmulation.Ie11EdgeMode;
        // 「从未定位过」的哨兵值：真实矩形不可能等于它
        private readonly Rectangle _unset = new Rectangle(int.MinValue, int.MinValue, 0, 0);

        private Rectangle _lastRect;     // 最近一次应用的物理像素矩形
        private IntPtr _browserHwnd;     // 浏览器主窗口句柄（Z 序锚点）
        private double _windowDipX = double.NaN; // 浏览器窗口左上角（DIP），用于句柄匹配
        private double _windowDipY = double.NaN;
        private double _scale = 1.0;     // 最近一次上报的设备像素比
        private bool _shown;
        private readonly string _sessionId;
        // 窗口被系统销毁（而非宿主主动关闭）时的上报回调，由 HostWindows 注入
        private readonly Action<OverlayForm> _onExternalDestroy;
        // 宿主主动销毁时置位：OnHandleDestroyed 据此跳过「被系统销毁」上报，避免二次回执
        internal bool HostClosing;
        private NewWindowSink _newWindowSink;
        private IConnectionPoint _eventPoint;
        private int _eventCookie = -1;

        public OverlayForm(Messenger messenger, string sessionId,
            Action<OverlayForm> onExternalDestroy)
        {
            _messenger = messenger;
            _sessionId = sessionId;
            _onExternalDestroy = onExternalDestroy;
            _lastRect = _unset;

            // —— 窗口特性 ——
            FormBorderStyle = FormBorderStyle.None;  // 无边框无标题栏：我们是「页面的一部分」
            ShowInTaskbar = false;                   // 叠加 WS_EX_TOOLWINDOW：任务栏与 Alt-Tab 都不出现
            StartPosition = FormStartPosition.Manual;
            AutoScaleMode = AutoScaleMode.None;      // 定位完全由扩展下发，WinForms 自动缩放只会添乱
            Size = new Size(1, 1);
            Location = new Point(-32000, -32000);    // 屏幕外待命，避免首次定位前的残影
            BackColor = Color.White;

            _browser = CreateBrowser();
            Controls.Add(_browser);
            // 立刻创建子控件句柄：后续的 COM 导航（ActiveXInstance）依赖它存在。
            IntPtr browserHandle = _browser.Handle;
            // 立刻创建本窗体句柄：HostWindows 里的 SetWindowOwner 与 Post 依赖它存在。
            IntPtr formHandle = Handle;

            // 新窗口事件的接收器必须挂在控件就绪之后
            HookNewWindowEvents();

            _clickFilter = new ContentClickFilter(this);
            Application.AddMessageFilter(_clickFilter);
        }

        /// <summary>本窗口所属的会话标识（等于承载它的标签页 tabId）。</summary>
        public string SessionId
        {
            get { return _sessionId; }
        }

        /// <summary>
        /// 创建渲染控件。抽成方法是因为切换文档模式必须重建控件：
        /// FEATURE_BROWSER_EMULATION 只在控件实例化那一刻被读取，
        /// 运行中改注册表对已存在的 WebBrowser 无效。
        /// </summary>
        private WebBrowser CreateBrowser()
        {
            WebBrowser browser = new WebBrowser();
            browser.Dock = DockStyle.Fill;
            // 屏蔽 Trident 默认弹出的「脚本错误」对话框：覆盖层里的模态弹窗
            // 既破坏沉浸感，也没有合理的父级模态上下文。
            browser.ScriptErrorsSuppressed = true;
            browser.DocumentTitleChanged += delegate
            {
                // 把页面标题同步给扩展（用于历史记录）。
                // 标题里可能有引号等字符，由 JSON 序列器统一转义。
                _messenger.SendTitle(browser.DocumentTitle ?? "", _sessionId);
            };
            browser.NewWindow += delegate(object sender, CancelEventArgs e)
            {
                // 兜底：即使 NewWindow3 挂接失败，也绝不允许 IE 自己开裸窗口，
                // 那会脱离覆盖层；此时由扩展继续等待后续 navigator 行为。
                e.Cancel = true;
            };
            return browser;
        }

        /// <summary>
        /// 挂钩 DWebBrowserEvents2::NewWindow3，用于拿到 IE 内新窗口的目标地址。
        /// 拿不到连接点时退化：仍然取消新窗口，并如实上报一次错误，绝不崩溃。
        /// </summary>
        private void HookNewWindowEvents()
        {
            try
            {
                object activeX = _browser.ActiveXInstance;
                if (activeX == null)
                {
                    return;
                }

                IntPtr unknown = Marshal.GetIUnknownForObject(activeX);
                try
                {
                    object containerObject = Marshal.GetTypedObjectForIUnknown(
                        unknown, typeof(IConnectionPointContainer));
                    IConnectionPointContainer container = (IConnectionPointContainer)containerObject;
                    Guid eventGuid = typeof(DWebBrowserEvents2).GUID;
                    IConnectionPoint point;
                    container.FindConnectionPoint(ref eventGuid, out point);
                    if (point == null)
                    {
                        _messenger.SendError("无法获取 IE 事件连接点");
                        return;
                    }
                    _newWindowSink = new NewWindowSink(this);
                    int cookie;
                    point.Advise(_newWindowSink, out cookie);
                    _eventPoint = point;
                    _eventCookie = cookie;
                }
                finally
                {
                    Marshal.Release(unknown);
                }
            }
            catch (Exception ex)
            {
                Diag.Write("HookNewWindowEvents 失败：" + ex);
                _messenger.SendError("无法挂钩 IE 新窗口事件：" + ex.Message);
            }
        }

        private void UnhookNewWindowEvents()
        {
            if (_eventPoint != null && _eventCookie >= 0)
            {
                try
                {
                    _eventPoint.Unadvise(_eventCookie);
                }
                catch (Exception)
                {
                    // 控件已在销毁流程里，解挂失败可忽略
                }
            }
            _eventCookie = -1;
            _eventPoint = null;
            _newWindowSink = null;
        }

        /// <summary>
        /// IE 内页面请求打开新窗口。目标地址交给扩展去开标签页，
        /// 新标签页同样以 IE 模式打开，并与本窗口共享 cookie 存储。
        /// </summary>
        internal void OnExternalPopup(string url)
        {
            string target = url == null ? string.Empty : url.Trim();
            if (target.Length == 0 || string.Equals(target, "about:blank", StringComparison.OrdinalIgnoreCase))
            {
                // 目标为空等于「开了个空白页」，对用户没有价值，直接丢弃
                _messenger.SendPopup(_sessionId, string.Empty);
                return;
            }
            _messenger.SendPopup(_sessionId, target);
        }

        /// <summary>由 HostWindows 关闭并销毁本窗口。</summary>
        internal void CloseAndDispose()
        {
            // 先标记「宿主主动销毁」：随后的 OnHandleDestroyed 据此跳过
            // 「被系统销毁」上报，避免对同一窗口回执两次 closed。
            HostClosing = true;
            UnhookNewWindowEvents();
            try
            {
                _browser.Stop();
            }
            catch (Exception)
            {
                // 尚未导航时 Stop 可能抛错
            }
            try
            {
                Close();
            }
            catch (Exception)
            {
                // 窗口可能已被系统销毁
            }
            Dispose();
        }

        /// <summary>
        /// 按扩展下发的文档模式应用注册表值，必要时重建控件。
        /// 注册表不可写时保持当前模式并如实上报，绝不假装切换成功。
        /// </summary>
        private void ApplyDocumentMode(Dictionary<string, object> message)
        {
            int want = BrowserEmulation.ModeFor(GetString(message, "docMode"));
            if (want == _emulation)
            {
                return;
            }
            if (!BrowserEmulation.TryApply(want))
            {
                _messenger.SendError("无法切换文档模式，已保持当前模式");
                return;
            }
            _emulation = want;
            RebuildBrowser();
        }

        /// <summary>销毁并重建渲染控件；调用方必须已经写好新的文档模式。</summary>
        private void RebuildBrowser()
        {
            UnhookNewWindowEvents();
            Controls.Remove(_browser);
            try
            {
                _browser.Stop();
            }
            catch (Exception)
            {
                // 尚未开始导航时 Stop 可能抛错，忽略即可
            }
            _browser.Dispose();
            _browser = CreateBrowser();
            Controls.Add(_browser);
            // 立刻建句柄：COM 导航依赖它存在
            IntPtr rebuiltHandle = _browser.Handle;
            GC.KeepAlive(rebuiltHandle);
            // 新控件的 COM 事件接收器必须重新挂接，否则重建后弹窗又会失效
            HookNewWindowEvents();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                if (_clickFilter != null)
                {
                    Application.RemoveMessageFilter(_clickFilter);
                }
                UnhookNewWindowEvents();
            }
            base.Dispose(disposing);
        }

        protected override void OnHandleDestroyed(EventArgs e)
        {
            base.OnHandleDestroyed(e);
            if (HostClosing || _onExternalDestroy == null)
            {
                return;
            }
            // 窗口在没有走宿主关闭流程的情况下被销毁（用户 / 系统关闭）。
            // WinForms 的句柄重建也会走到这里，但重建会立刻补发 OnHandleCreated；
            // 这里只做投递，判定延后到下一个消息循环完成，避免把重建误报成销毁。
            try
            {
                _onExternalDestroy(this);
            }
            catch (InvalidOperationException)
            {
                // 进程退出中，消息泵已停：无需处理
            }
        }

        // ------------------------------------------------------------------
        // 指令处理（UI 线程）
        // ------------------------------------------------------------------

        public void HandleCommand(Dictionary<string, object> message)
        {
            try
            {
                string cmd = GetString(message, "cmd");
                if (cmd == "open")
                {
                    HandleOpen(message);
                }
                else if (cmd == "bounds")
                {
                    HandleBounds(message);
                }
                else if (cmd == "visible")
                {
                    HandleVisible(message);
                }
                else if (cmd == "reload")
                {
                    HandleReload();
                }
                // ping / close 由 HostWindows 统一处理，不会到达窗口层；
                // 未知指令保持沉默：扩展升级新增指令时，旧宿主不至于刷屏报错
            }
            catch (Exception ex)
            {
                _messenger.SendError(ex.Message);
            }
        }

        private void HandleOpen(Dictionary<string, object> message)
        {
            // 先解析矩形：TryGetPhysicalRect 会同步 _scale，
            // 后面按浏览器窗口 DIP 坐标查找句柄时要用它换算物理像素。
            Rectangle rect;
            bool hasRect = TryGetPhysicalRect(message, out rect);

            double windowX;
            double windowY;
            if (TryGetWindowPoint(message, out windowX, out windowY))
            {
                _windowDipX = windowX;
                _windowDipY = windowY;
                _browserHwnd = FindBrowserWindow();
            }
            else if (_browserHwnd != IntPtr.Zero && !Win32.IsWindow(_browserHwnd))
            {
                // 浏览器窗口可能被关闭后重开过，用缓存的坐标重新找一次
                _browserHwnd = FindBrowserWindow();
            }

            if (hasRect)
            {
                ApplyRect(rect);
            }

            string url = GetString(message, "url");
            if (string.IsNullOrEmpty(url))
            {
                _messenger.SendError("open 缺少 url");
                return;
            }
            if (!IsNavigableUrl(url))
            {
                _messenger.SendError("不支持的地址：" + url);
                return;
            }

            if (!_shown)
            {
                // SW_SHOWNOACTIVATE：显示但不激活。覆盖层出现的一瞬间
                // 不能把焦点从浏览器抢走。
                Win32.ShowWindow(Handle, Win32.SW_SHOWNOACTIVATE);
                _shown = true;
                MaintainZOrder();
            }
            // 文档模式可能在两次 open 之间被用户改过：先应用再导航，
            // 因为控件只在实例化那一刻读取该注册表值。
            ApplyDocumentMode(message);

            NavigateWithCompatHeader(url);
        }

        private void HandleBounds(Dictionary<string, object> message)
        {
            Rectangle rect;
            if (TryGetPhysicalRect(message, out rect))
            {
                ApplyRect(rect);
            }
            double windowX;
            double windowY;
            if (TryGetWindowPoint(message, out windowX, out windowY))
            {
                _windowDipX = windowX;
                _windowDipY = windowY;
            }
            if (_browserHwnd != IntPtr.Zero && !Win32.IsWindow(_browserHwnd))
            {
                _browserHwnd = FindBrowserWindow();
            }
        }

        private void HandleVisible(Dictionary<string, object> message)
        {
            // 兼容 value / visible 两种字段名
            bool show = GetBool(message, "value", GetBool(message, "visible", false));
            if (show)
            {
                if (!_shown && _lastRect != _unset)
                {
                    Win32.ShowWindow(Handle, Win32.SW_SHOWNOACTIVATE);
                    _shown = true;
                    MaintainZOrder();
                }
            }
            else if (_shown)
            {
                // 隐藏时不参与 Z 序抢占：隐藏的窗口自然脱离可见层级，
                // 之后重新显示时再由 MaintainZOrder 归位。
                Win32.ShowWindow(Handle, Win32.SW_HIDE);
                _shown = false;
            }
        }

        private void HandleReload()
        {
            if (_browser.Url == null)
            {
                return;
            }
            try
            {
                _browser.Refresh();
            }
            catch (Exception ex)
            {
                _messenger.SendError(ex.Message);
            }
        }

        /// <summary>用户点击了 IE 内容区。由 ContentClickFilter 调用（UI 线程）。</summary>
        public void OnContentClick()
        {
            _messenger.SendEvent(Messenger.EVENT_CLICK, _sessionId);
        }

        // ------------------------------------------------------------------
        // 定位与 Z 序
        // ------------------------------------------------------------------

        private void ApplyRect(Rectangle rect)
        {
            // 防闪烁：矩形与上次完全一致时跳过 SetWindowPos。
            // 舞台页以 16ms 节流连发 bounds，绝大多数帧的矩形并没有变，
            // 重复 SetWindowPos 只会触发多余的重绘与 ActiveX 内部布局抖动。
            if (rect == _lastRect)
            {
                MaintainZOrder();
                return;
            }
            _lastRect = rect;

            IntPtr insertAfter;
            bool keepCurrentZ;
            ComputeZOrder(out insertAfter, out keepCurrentZ);

            // 直接走 Win32 定位而不是 Form.Location/Size：
            // WinForms 属性会经过一轮布局同步，拖动时容易看到整窗重绘。
            uint flags = Win32.SWP_NOACTIVATE;
            if (keepCurrentZ)
            {
                flags |= Win32.SWP_NOZORDER;
            }
            Win32.SetWindowPos(Handle, insertAfter,
                rect.X, rect.Y, rect.Width, rect.Height, flags);
        }

        private void ComputeZOrder(out IntPtr insertAfter, out bool keepCurrentZ)
        {
            // Z 序三明治：目标层次是「浏览器主窗口之上、浏览器自身弹层之下」。
            // 浏览器的菜单、气泡、扩展弹窗都是独立的 Chrome_WidgetWin_ 顶层窗口，
            // 它们打开时会插到主窗口上方；我们要贴着「主窗口正上方那个窗口」的
            // 下面插入，既不被浏览器盖住，也不遮住浏览器的弹层。
            insertAfter = Win32.HWND_TOP;
            keepCurrentZ = false;

            IntPtr anchor = _browserHwnd;
            if (anchor == IntPtr.Zero || !Win32.IsWindow(anchor))
            {
                // 找不到浏览器主窗口（扩展没给窗口坐标 / 浏览器窗口已销毁）：
                // 按约定退化到置顶，可见性优先，不报错不崩溃。
                return;
            }

            IntPtr above = Win32.GetWindow(anchor, Win32.GW_HWNDPREV);
            if (above == Handle)
            {
                // 我们已经处在三明治的最佳位置：不要再动 Z 序。
                // 多余的 Z 序操作会引发焦点抖动和不必要的重绘。
                keepCurrentZ = true;
            }
            else if (above != IntPtr.Zero)
            {
                // 浏览器上方有别的层（菜单、气泡或别的应用窗口）：
                // 贴着它下面插，不越权盖住别人。
                insertAfter = above;
            }
            // above == IntPtr.Zero：浏览器主窗口本身就是最顶层，置顶即紧贴其上方。
        }

        internal void MaintainZOrder()
        {
            if (!_shown || _lastRect == _unset)
            {
                return;
            }
            // 没有锚点时绝不做周期性置顶：那会让我们跟浏览器的弹层互相打架。
            if (_browserHwnd == IntPtr.Zero)
            {
                return;
            }
            if (!Win32.IsWindow(_browserHwnd))
            {
                _browserHwnd = FindBrowserWindow();
                if (_browserHwnd == IntPtr.Zero)
                {
                    return;
                }
            }

            IntPtr insertAfter;
            bool keepCurrentZ;
            ComputeZOrder(out insertAfter, out keepCurrentZ);
            if (keepCurrentZ)
            {
                return;
            }
            Win32.SetWindowPos(Handle, insertAfter, 0, 0, 0, 0,
                Win32.SWP_NOACTIVATE | Win32.SWP_NOMOVE | Win32.SWP_NOSIZE);
        }

        /// <summary>
        /// 按扩展下发的浏览器窗口 DIP 坐标查找浏览器主窗口句柄。
        /// 找不到返回 IntPtr.Zero，调用方退化到 HWND_TOP，绝不能因此崩溃。
        /// </summary>
        private IntPtr FindBrowserWindow()
        {
            if (double.IsNaN(_windowDipX) || double.IsNaN(_windowDipY))
            {
                return IntPtr.Zero;
            }
            // 扩展给的窗口坐标是 DIP；进程是 PerMonitorV2 感知，
            // GetWindowRect 拿到的是物理像素，必须先乘 scale 才能比较。
            int px = ToPhysical(_windowDipX);
            int py = ToPhysical(_windowDipY);

            // 第一轮只认带标题栏的框架窗口：浏览器的气泡、菜单等弹层同样叫
            // Chrome_WidgetWin_，但没有 WS_CAPTION，用这个特征先排除它们。
            IntPtr best = FindNearestBrowserWindow(px, py, true);
            if (best == IntPtr.Zero)
            {
                best = FindNearestBrowserWindow(px, py, false);
            }
            return best;
        }

        private IntPtr FindNearestBrowserWindow(int px, int py, bool requireCaption)
        {
            IntPtr best = IntPtr.Zero;
            long bestDistance = long.MaxValue;
            Win32.EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
            {
                if (!Win32.IsWindowVisible(hWnd))
                {
                    return true;
                }
                string className = Win32.GetWindowClass(hWnd);
                // Chrome / Edge / Chromium 的顶层窗口类名都是 Chrome_WidgetWin_ 前缀
                if (className == null || !className.StartsWith("Chrome_WidgetWin_"))
                {
                    return true;
                }
                if (requireCaption && (Win32.GetWindowStyle(hWnd) & Win32.WS_CAPTION) == 0)
                {
                    return true;
                }
                Win32.RECT rect;
                if (!Win32.GetWindowRect(hWnd, out rect))
                {
                    return true;
                }
                // 按左上角距离取最近：多显示器与缩放差异会让坐标有细微偏差，
                // 「最近」比「精确相等」健壮得多。
                long dx = rect.Left - px;
                long dy = rect.Top - py;
                long distance = dx * dx + dy * dy;
                if (distance < bestDistance)
                {
                    bestDistance = distance;
                    best = hWnd;
                }
                return true;
            }, IntPtr.Zero);
            return best;
        }

        // ------------------------------------------------------------------
        // 导航
        // ------------------------------------------------------------------

        private void NavigateWithCompatHeader(string url)
        {
            try
            {
                // 注册表的 FEATURE_BROWSER_EMULATION 已按用户选择的文档模式设定，
                // 但页面自己声明的 <meta http-equiv="X-UA-Compatible"> 仍可能把文档
                // 模式拉低。我们控制不了页面内容，就在导航请求上附加对应的
                // X-UA-Compatible 请求头，等效于给主地址注入该 meta。
                // （页面内链接产生的后续导航不带此头，但那类页面仍受注册表约束。）
                object flags = null;
                object target = null;
                object post = null;
                object headers = "X-UA-Compatible: " + BrowserEmulation.HeaderFor(_emulation) + "\r\n";
                IBrowserNavigate browser = (IBrowserNavigate)_browser.ActiveXInstance;
                browser.Navigate(url, ref flags, ref target, ref post, ref headers);
            }
            catch (Exception)
            {
                // COM 通道异常时退回普通导航，可用性优先
                try
                {
                    _browser.Navigate(url);
                }
                catch (Exception ex)
                {
                    _messenger.SendError("导航失败：" + ex.Message);
                }
            }
        }

        /// <summary>只放行 http/https：宿主不应被诱导打开本地文件或浏览器内部页面。</summary>
        private static bool IsNavigableUrl(string url)
        {
            Uri uri;
            if (!Uri.TryCreate(url, UriKind.Absolute, out uri))
            {
                return false;
            }
            string scheme = uri.Scheme.ToLowerInvariant();
            return scheme == "http" || scheme == "https";
        }

        // ------------------------------------------------------------------
        // 报文字段解析（宽容解析：字段缺失或类型异常时保持现状，不抛错）
        // ------------------------------------------------------------------

        /// <summary>
        /// 解析矩形并换算物理像素。矩形是 DIP，物理像素 = round(DIP × scale)。
        /// </summary>
        private bool TryGetPhysicalRect(Dictionary<string, object> message, out Rectangle rect)
        {
            rect = new Rectangle();
            object boundsObj;
            Dictionary<string, object> bounds = null;
            if (message.TryGetValue("bounds", out boundsObj))
            {
                bounds = boundsObj as Dictionary<string, object>;
            }
            // 容错：字段也可能平铺在报文顶层
            Dictionary<string, object> source = bounds ?? message;

            double x = GetNumber(source, "x");
            if (double.IsNaN(x)) x = GetNumber(source, "left");
            double y = GetNumber(source, "y");
            if (double.IsNaN(y)) y = GetNumber(source, "top");
            double width = GetNumber(source, "width");
            double height = GetNumber(source, "height");
            double scale = GetNumber(source, "scale");
            if (double.IsNaN(scale) || scale <= 0)
            {
                scale = _scale; // 缺 scale 时沿用上次的缩放
            }
            if (double.IsNaN(x) || double.IsNaN(y) ||
                double.IsNaN(width) || double.IsNaN(height) ||
                width <= 0 || height <= 0)
            {
                // 矩形不完整或面积为零（浏览器最小化中）：保持现状
                return false;
            }
            _scale = scale;
            rect = new Rectangle(
                ToPhysical(x), ToPhysical(y), ToPhysical(width), ToPhysical(height));
            return true;
        }

        /// <summary>解析浏览器窗口左上角（DIP），用于查找浏览器主窗口句柄。</summary>
        private bool TryGetWindowPoint(Dictionary<string, object> message,
            out double x, out double y)
        {
            x = double.NaN;
            y = double.NaN;
            object holder;
            Dictionary<string, object> win = null;
            if (message.TryGetValue("win", out holder))
            {
                win = holder as Dictionary<string, object>;
            }
            if (win == null && message.TryGetValue("window", out holder))
            {
                win = holder as Dictionary<string, object>;
            }

            if (win != null)
            {
                x = GetNumber(win, "x");
                if (double.IsNaN(x)) x = GetNumber(win, "left");
                y = GetNumber(win, "y");
                if (double.IsNaN(y)) y = GetNumber(win, "top");
            }
            else
            {
                x = GetNumber(message, "winX");
                if (double.IsNaN(x)) x = GetNumber(message, "winLeft");
                y = GetNumber(message, "winY");
                if (double.IsNaN(y)) y = GetNumber(message, "winTop");
            }
            return !double.IsNaN(x) && !double.IsNaN(y);
        }

        private int ToPhysical(double dip)
        {
            return (int)Math.Round(dip * _scale);
        }

        private static string GetString(Dictionary<string, object> map, string key)
        {
            if (map == null)
            {
                return null;
            }
            object value;
            if (!map.TryGetValue(key, out value) || value == null)
            {
                return null;
            }
            return Convert.ToString(value);
        }

        private static double GetNumber(Dictionary<string, object> map, string key)
        {
            if (map == null)
            {
                return double.NaN;
            }
            object value;
            if (!map.TryGetValue(key, out value) || value == null)
            {
                return double.NaN;
            }
            try
            {
                return Convert.ToDouble(value);
            }
            catch (Exception)
            {
                return double.NaN;
            }
        }

        private static bool GetBool(Dictionary<string, object> map, string key, bool fallback)
        {
            if (map == null)
            {
                return fallback;
            }
            object value;
            if (!map.TryGetValue(key, out value) || value == null)
            {
                return fallback;
            }
            try
            {
                return Convert.ToBoolean(value);
            }
            catch (Exception)
            {
                return fallback;
            }
        }
    }

    /// <summary>
    /// 「点击 IE 内容区」上报。
    /// WebBrowser 是 ActiveX 容器，鼠标消息全部被内部子窗口吃掉，
    /// WinForms 层的 Click / MouseDown 事件永远不会触发。
    /// 用应用级消息过滤器在消息泵入口观察 WM_LBUTTONDOWN，
    /// 判断命中是否落在覆盖层的窗口树内。
    /// </summary>
    internal sealed class ContentClickFilter : IMessageFilter
    {
        private readonly OverlayForm _target;

        public ContentClickFilter(OverlayForm target)
        {
            _target = target;
        }

        public bool PreFilterMessage(ref Message m)
        {
            if (m.Msg == Win32.WM_LBUTTONDOWN)
            {
                IntPtr root = Win32.GetAncestor(m.HWnd, Win32.GA_ROOT);
                if (root == _target.Handle)
                {
                    _target.OnContentClick();
                }
            }
            return false; // 只观察，永不吞消息，否则 IE 内的交互会失效
        }
    }

    /// <summary>
    /// Trident 文档模式注册。FEATURE_BROWSER_EMULATION 决定 WebBrowser 控件
    /// 把页面当哪个版本的 IE 解析，默认值是 IE7，大量现代页面会直接渲染崩坏。
    /// 11001 = IE11 边缘模式。值名必须与进程可执行文件名一致，因此按当前进程名写。
    /// install.ps1 会写一遍，这里做运行时自愈：exe 改名或重装系统后依然生效。
    /// </summary>
    internal static class BrowserEmulation
    {
        public const int Ie11EdgeMode = 11001;
        public const int Ie8Mode = 8000;
        public const int Ie7Standard = 7000;

        private const string KeyPath =
            @"Software\Microsoft\Internet Explorer\Main\FeatureControl\FEATURE_BROWSER_EMULATION";

        /// <summary>值名必须与进程可执行文件名一致，因此按当前进程名推导。</summary>
        private static string ValueName
        {
            get { return Process.GetCurrentProcess().ProcessName + ".exe"; }
        }

        /// <summary>把扩展下发的文档模式映射为注册表数值。</summary>
        public static int ModeFor(string docMode)
        {
            if (string.Equals(docMode, "ie8", StringComparison.OrdinalIgnoreCase))
            {
                return Ie8Mode;
            }
            if (string.Equals(docMode, "ie7", StringComparison.OrdinalIgnoreCase))
            {
                return Ie7Standard;
            }
            return Ie11EdgeMode;
        }

        /// <summary>文档模式对应的 X-UA-Compatible 请求头值。</summary>
        public static string HeaderFor(int mode)
        {
            if (mode == Ie8Mode)
            {
                return "IE=8";
            }
            if (mode == Ie7Standard)
            {
                return "IE=7";
            }
            return "IE=edge";
        }

        /// <summary>启动时自愈：确保当前进程被登记为 IE11 边缘模式。</summary>
        public static void EnsureRegistered()
        {
            TryApply(Ie11EdgeMode);
        }

        /// <summary>
        /// 写入指定文档模式。返回是否写入成功；
        /// 失败时调用方应保持原模式并如实上报，绝不假装切换成功。
        /// </summary>
        public static bool TryApply(int mode)
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.CreateSubKey(KeyPath))
                {
                    if (key == null)
                    {
                        return false;
                    }
                    object current = key.GetValue(ValueName);
                    if (current is int && (int)current == mode)
                    {
                        return true;
                    }
                    key.SetValue(ValueName, mode, RegistryValueKind.DWord);
                    return true;
                }
            }
            catch (Exception)
            {
                // 注册表不可写时宿主仍可工作，只是文档模式保持现状
                return false;
            }
        }
    }

    /// <summary>
    /// IWebBrowser2 的最小 IDispatch 视图，只声明 Navigate（DISPID 104）。
    /// 用只含目标方法的 IDispatch 接口做局部声明是安全的：调用按 DispId 走
    /// IDispatch::Invoke，不依赖虚表布局，因此无需引用 SHDocVw 互操作程序集。
    /// </summary>
    [ComImport]
    [Guid("D30C1661-CDAF-11d0-8A3E-00C04FC9E26E")]
    [InterfaceType(ComInterfaceType.InterfaceIsIDispatch)]
    internal interface IBrowserNavigate
    {
        [DispId(104)]
        void Navigate(string url, ref object flags, ref object targetFrameName,
            ref object postData, ref object headers);
    }

    /// <summary>本工程用到的 Win32 声明。</summary>
    internal static class Win32
    {
        public static readonly IntPtr HWND_TOP = IntPtr.Zero;

        public const uint GW_HWNDPREV = 3;
        public const int GWL_STYLE = -16;
        public const int GWLP_HWNDPARENT = -8;
        public const long WS_CAPTION = 0x00C00000L;
        public const int WM_LBUTTONDOWN = 0x0201;
        public const uint GA_ROOT = 2;
        public const int SW_HIDE = 0;
        public const int SW_SHOWNOACTIVATE = 4;
        public const uint SWP_NOSIZE = 0x0001;
        public const uint SWP_NOMOVE = 0x0002;
        public const uint SWP_NOZORDER = 0x0004;
        public const uint SWP_NOACTIVATE = 0x0010;

        // 前台窗口变化事件：用于在浏览器被激活的同一轮消息里抢回 Z 序
        public const uint EVENT_SYSTEM_FOREGROUND = 0x0003;
        public const uint WINEVENT_OUTOFCONTEXT = 0x0000;

        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        public delegate void WinEventProc(
            IntPtr hWinEventHook, uint eventType, IntPtr hWnd, int idObject,
            int idChild, uint dwEventThread, uint dwmsEventTime);

        [DllImport("user32.dll")]
        public static extern IntPtr SetWinEventHook(
            uint eventMin, uint eventMax, IntPtr hmodWinEventProc, WinEventProc lpfnWinEventProc,
            uint idProcess, uint idThread, uint dwFlags);

        [DllImport("user32.dll")]
        public static extern bool UnhookWinEvent(IntPtr hWinEventHook);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter,
            int x, int y, int cx, int cy, uint flags);

        [DllImport("user32.dll")]
        public static extern IntPtr GetWindow(IntPtr hWnd, uint cmd);

        [DllImport("user32.dll")]
        public static extern bool IsWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern int GetWindowLong(IntPtr hWnd, int index);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern int SetWindowLong(IntPtr hWnd, int index, int value);

        [DllImport("user32.dll", SetLastError = true, EntryPoint = "SetWindowLongPtrW")]
        private static extern IntPtr SetWindowLongPtr64(IntPtr hWnd, int index, IntPtr value);

        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hWnd, int command);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumWindowsProc proc, IntPtr lParam);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern int GetClassName(IntPtr hWnd, StringBuilder className, int maxCount);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        public static void SetWindowOwner(IntPtr hWnd, IntPtr owner)
        {
            // GWLP_HWNDPARENT 在 64 位进程必须走 SetWindowLongPtr；
            // 32 位 Windows 没有 SetWindowLongPtr 导出，用 SetWindowLong 即可
            //（anycpu 下两个分支都可能被执行到）。
            if (IntPtr.Size == 8)
            {
                SetWindowLongPtr64(hWnd, GWLP_HWNDPARENT, owner);
            }
            else
            {
                SetWindowLong(hWnd, GWLP_HWNDPARENT, owner.ToInt32());
            }
        }

        public static int GetWindowStyle(IntPtr hWnd)
        {
            return GetWindowLong(hWnd, GWL_STYLE);
        }

        public static string GetWindowClass(IntPtr hWnd)
        {
            StringBuilder builder = new StringBuilder(64);
            int count = GetClassName(hWnd, builder, builder.Capacity);
            return count > 0 ? builder.ToString() : null;
        }
    }
}
