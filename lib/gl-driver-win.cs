using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;

public static class GlDriverRunner {
    const uint GL_VENDOR = 0x1F00;
    const uint GL_RENDERER = 0x1F01;
    const uint GL_VERSION = 0x1F02;
    const uint GL_FRAGMENT_SHADER = 0x8B30;
    const uint GL_VERTEX_SHADER = 0x8B31;
    const uint GL_GEOMETRY_SHADER = 0x8DD9;
    const uint GL_TESS_EVALUATION_SHADER = 0x8E87;
    const uint GL_TESS_CONTROL_SHADER = 0x8E88;
    const uint GL_COMPUTE_SHADER = 0x91B9;
    const uint GL_COMPILE_STATUS = 0x8B81;
    const uint GL_LINK_STATUS = 0x8B82;
    const uint GL_INFO_LOG_LENGTH = 0x8B84;

    [StructLayout(LayoutKind.Sequential)]
    struct PIXELFORMATDESCRIPTOR {
        public ushort nSize, nVersion;
        public uint dwFlags;
        public byte iPixelType, cColorBits, cRedBits, cRedShift, cGreenBits, cGreenShift, cBlueBits, cBlueShift;
        public byte cAlphaBits, cAlphaShift, cAccumBits, cAccumRedBits, cAccumGreenBits, cAccumBlueBits, cAccumAlphaBits;
        public byte cDepthBits, cStencilBits, cAuxBuffers, iLayerType, bReserved;
        public uint dwLayerMask, dwVisibleMask, dwDamageMask;
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr CreateWindowEx(uint exStyle, string cls, string name, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
    [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr hwnd);
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr hwnd, IntPtr dc);
    [DllImport("gdi32.dll")] static extern int ChoosePixelFormat(IntPtr hdc, ref PIXELFORMATDESCRIPTOR pfd);
    [DllImport("gdi32.dll")] static extern bool SetPixelFormat(IntPtr hdc, int fmt, ref PIXELFORMATDESCRIPTOR pfd);
    [DllImport("opengl32.dll")] static extern IntPtr wglCreateContext(IntPtr hdc);
    [DllImport("opengl32.dll")] static extern bool wglMakeCurrent(IntPtr hdc, IntPtr hglrc);
    [DllImport("opengl32.dll")] static extern bool wglDeleteContext(IntPtr hglrc);
    [DllImport("opengl32.dll")] static extern IntPtr glGetString(uint name);
    [DllImport("opengl32.dll", CharSet = CharSet.Ansi)] static extern IntPtr wglGetProcAddress(string name);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate uint GlCreateShader(uint type);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void GlShaderSource(uint shader, int count, IntPtr[] strings, int[] lengths);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void GlCompileShader(uint shader);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void GlGetShaderiv(uint shader, uint pname, out int param);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void GlGetShaderInfoLog(uint shader, int maxLength, out int length, byte[] infoLog);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void GlDeleteShader(uint shader);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate uint GlCreateProgram();
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void GlAttachShader(uint program, uint shader);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void GlLinkProgram(uint program);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void GlGetProgramiv(uint program, uint pname, out int param);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void GlGetProgramInfoLog(uint program, int maxLength, out int length, byte[] infoLog);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void GlDeleteProgram(uint program);

    static T LoadProc<T>(string name) where T : class {
        IntPtr ptr = wglGetProcAddress(name);
        if (ptr == IntPtr.Zero) throw new InvalidOperationException("OpenGL driver missing proc: " + name);
        return Marshal.GetDelegateForFunctionPointer(ptr, typeof(T)) as T;
    }

    static uint StageToEnum(string stage) {
        switch (stage) {
            case "vert": return GL_VERTEX_SHADER;
            case "frag": return GL_FRAGMENT_SHADER;
            case "geom": return GL_GEOMETRY_SHADER;
            case "tesc": return GL_TESS_CONTROL_SHADER;
            case "tese": return GL_TESS_EVALUATION_SHADER;
            case "comp": return GL_COMPUTE_SHADER;
            default: throw new ArgumentException("Unknown shader stage: " + stage);
        }
    }

    public static void RunBatch(string batchPath, string outPath) {
        var ser = new JavaScriptSerializer();
        ser.MaxJsonLength = int.MaxValue;
        var batch = ser.Deserialize<Dictionary<string, object>>(File.ReadAllText(batchPath, Encoding.UTF8));
        var jobs = batch["jobs"] as System.Collections.ArrayList;

        IntPtr hwnd = CreateWindowEx(0, "STATIC", "", 0, 0, 0, 1, 1, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
        if (hwnd == IntPtr.Zero) throw new InvalidOperationException("CreateWindowEx failed");
        IntPtr hdc = GetDC(hwnd);
        IntPtr ctx = IntPtr.Zero;

        try {
            var pfd = new PIXELFORMATDESCRIPTOR {
                nSize = (ushort)Marshal.SizeOf(typeof(PIXELFORMATDESCRIPTOR)),
                nVersion = 1,
                dwFlags = 0x20 | 0x04,
                iPixelType = 0,
                cColorBits = 32,
                cDepthBits = 24
            };
            int fmt = ChoosePixelFormat(hdc, ref pfd);
            if (fmt == 0 || !SetPixelFormat(hdc, fmt, ref pfd)) throw new InvalidOperationException("SetPixelFormat failed");
            ctx = wglCreateContext(hdc);
            if (ctx == IntPtr.Zero || !wglMakeCurrent(hdc, ctx)) throw new InvalidOperationException("wglCreateContext failed");

            string vendor = Marshal.PtrToStringAnsi(glGetString(GL_VENDOR)) ?? "unknown";
            string renderer = Marshal.PtrToStringAnsi(glGetString(GL_RENDERER)) ?? "unknown";
            string version = Marshal.PtrToStringAnsi(glGetString(GL_VERSION)) ?? "unknown";

            var glCreateShader = LoadProc<GlCreateShader>("glCreateShader");
            var glShaderSource = LoadProc<GlShaderSource>("glShaderSource");
            var glCompileShader = LoadProc<GlCompileShader>("glCompileShader");
            var glGetShaderiv = LoadProc<GlGetShaderiv>("glGetShaderiv");
            var glGetShaderInfoLog = LoadProc<GlGetShaderInfoLog>("glGetShaderInfoLog");
            var glDeleteShader = LoadProc<GlDeleteShader>("glDeleteShader");
            var glCreateProgram = LoadProc<GlCreateProgram>("glCreateProgram");
            var glAttachShader = LoadProc<GlAttachShader>("glAttachShader");
            var glLinkProgram = LoadProc<GlLinkProgram>("glLinkProgram");
            var glGetProgramiv = LoadProc<GlGetProgramiv>("glGetProgramiv");
            var glGetProgramInfoLog = LoadProc<GlGetProgramInfoLog>("glGetProgramInfoLog");
            var glDeleteProgram = LoadProc<GlDeleteProgram>("glDeleteProgram");

            var results = new List<Dictionary<string, object>>();

            foreach (Dictionary<string, object> job in jobs) {
                var id = job["id"];
                bool doLink = job.ContainsKey("link") && Convert.ToBoolean(job["link"]);
                var stages = job["stages"] as System.Collections.ArrayList;
                var shaderIds = new List<uint>();
                var logs = new List<string>();
                bool allCompiled = true;
                bool linkFailed = false;

                try {
                    foreach (Dictionary<string, object> st in stages) {
                        string stageName = Convert.ToString(st["stage"]);
                        string filePath = Convert.ToString(st["path"]);
                        byte[] srcBytes = File.ReadAllBytes(filePath);
                        uint shader = glCreateShader(StageToEnum(stageName));
                        shaderIds.Add(shader);

                        IntPtr buf = Marshal.AllocHGlobal(srcBytes.Length + 1);
                        try {
                            Marshal.Copy(srcBytes, 0, buf, srcBytes.Length);
                            Marshal.WriteByte(buf, srcBytes.Length, 0);
                            glShaderSource(shader, 1, new IntPtr[] { buf }, new int[] { srcBytes.Length });
                        } finally {
                            Marshal.FreeHGlobal(buf);
                        }

                        glCompileShader(shader);
                        int status;
                        glGetShaderiv(shader, GL_COMPILE_STATUS, out status);
                        if (status == 0) {
                            allCompiled = false;
                            int logLen;
                            glGetShaderiv(shader, GL_INFO_LOG_LENGTH, out logLen);
                            string logText = "";
                            if (logLen > 1) {
                                byte[] logBuf = new byte[logLen];
                                int written;
                                glGetShaderInfoLog(shader, logLen, out written, logBuf);
                                logText = Encoding.UTF8.GetString(logBuf, 0, Math.Max(0, written)).Trim();
                            }
                            logs.Add(filePath + "\n" + (string.IsNullOrEmpty(logText) ? "ERROR: Shader compilation failed." : logText));
                        }
                    }

                    if (allCompiled && doLink && shaderIds.Count > 1) {
                        uint prog = glCreateProgram();
                        try {
                            foreach (uint s in shaderIds) glAttachShader(prog, s);
                            glLinkProgram(prog);
                            int linkStatus;
                            glGetProgramiv(prog, GL_LINK_STATUS, out linkStatus);
                            if (linkStatus == 0) {
                                linkFailed = true;
                                int logLen;
                                glGetProgramiv(prog, GL_INFO_LOG_LENGTH, out logLen);
                                string logText = "";
                                if (logLen > 1) {
                                    byte[] logBuf = new byte[logLen];
                                    int written;
                                    glGetProgramInfoLog(prog, logLen, out written, logBuf);
                                    logText = Encoding.UTF8.GetString(logBuf, 0, Math.Max(0, written)).Trim();
                                }
                                logs.Add("ERROR: Linking program failed:\n" + (string.IsNullOrEmpty(logText) ? "Link error." : logText));
                            }
                        } finally {
                            glDeleteProgram(prog);
                        }
                    }
                } finally {
                    foreach (uint s in shaderIds) glDeleteShader(s);
                }

                results.Add(new Dictionary<string, object> {
                    { "id", id },
                    { "ok", allCompiled && !linkFailed },
                    { "linkOnly", allCompiled && linkFailed },
                    { "log", string.Join("\n\n", logs) }
                });
            }

            var output = new Dictionary<string, object> {
                { "vendor", vendor },
                { "renderer", renderer },
                { "version", version },
                { "results", results }
            };
            File.WriteAllText(outPath, ser.Serialize(output), new UTF8Encoding(false));
        } finally {
            if (ctx != IntPtr.Zero) {
                wglMakeCurrent(IntPtr.Zero, IntPtr.Zero);
                wglDeleteContext(ctx);
            }
            ReleaseDC(hwnd, hdc);
            DestroyWindow(hwnd);
        }
    }

    public static int Main(string[] args) {
        if (args.Length < 2) {
            Console.Error.WriteLine("Usage: gl-driver.exe <batchPath> <outPath>");
            return 2;
        }
        try {
            RunBatch(args[0], args[1]);
            return 0;
        } catch (Exception ex) {
            Console.Error.WriteLine(ex.ToString());
            return 1;
        }
    }
}
