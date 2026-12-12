// NetRepair Core - 网络诊断与修复后端
// 编译: cl /std:c++17 /EHsc /O2 main.cpp /link iphlpapi.lib ws2_32.lib
// 用法:
//   NetRepair.exe --scan          输出 JSON 诊断结果
//   NetRepair.exe --fix-all       执行全部可修复项
//   NetRepair.exe --fix <id>      修复单项
//   NetRepair.exe --version

#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <iphlpapi.h>
#include <icmpapi.h>
#include <shellapi.h>
#include <string>
#include <vector>
#include <algorithm>
#include <map>
#include <cwctype>
#include <thread>
#include <set>
#include <mutex>
#include <netioapi.h>
#include <lm.h>
#include <cctype>
#include <fstream>
#include <sstream>
#include <iostream>
#include <ctime>
#include <cstdio>

#pragma comment(lib, "iphlpapi.lib")
#pragma comment(lib, "ws2_32.lib")

// ---------- 基础工具 ----------
static std::string ToUtf8(const std::wstring& w) {
    if (w.empty()) return "";
    int n = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), nullptr, 0, nullptr, nullptr);
    std::string s(n, 0);
    WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), &s[0], n, nullptr, nullptr);
    return s;
}

static std::wstring ToWide(const std::string& s) {
    if (s.empty()) return L"";
    int n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), nullptr, 0);
    std::wstring w(n, 0);
    MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), &w[0], n);
    return w;
}

// 严格判断整段字节是否为合法 UTF-8：拒绝过长编码(overlong)、代理区(U+D800..DFFF)、> U+10FFFF
static bool IsValidUtf8(const std::string& s) {
    size_t i = 0, n = s.size();
    while (i < n) {
        unsigned char c = (unsigned char)s[i];
        if (c < 0x80) { i++; continue; }

        int len = 0;
        unsigned int cp = 0;
        if ((c & 0xE0) == 0xC0) { len = 2; cp = c & 0x1F; }
        else if ((c & 0xF0) == 0xE0) { len = 3; cp = c & 0x0F; }
        else if ((c & 0xF8) == 0xF0) { len = 4; cp = c & 0x07; }
        else return false;                       // 0x80..0xBF 孤立续字节 / 0xF8..0xFF
        if (i + (size_t)len > n) return false;

        for (int k = 1; k < len; k++) {
            unsigned char cc = (unsigned char)s[i + k];
            if ((cc & 0xC0) != 0x80) return false;
            cp = (cp << 6) | (cc & 0x3F);
        }
        if (len == 2 && cp < 0x80) return false;
        if (len == 3 && cp < 0x800) return false;
        if (len == 4 && cp < 0x10000) return false;
        if (cp >= 0xD800 && cp <= 0xDFFF) return false;
        if (cp > 0x10FFFF) return false;

        i += (size_t)len;
    }
    return true;
}

// 把非法 UTF-8 字节序列替换成 U+FFFD，合法多字节原样保留；输出一定是可被 JSON 消费的 UTF-8
static std::string SanitizeUtf8(const std::string& s) {
    if (IsValidUtf8(s)) return s;
    static const char kReplacement[] = "\xEF\xBF\xBD";   // U+FFFD
    std::string o;
    o.reserve(s.size() + 8);
    size_t i = 0, n = s.size();
    while (i < n) {
        unsigned char c = (unsigned char)s[i];
        if (c < 0x80) { o.push_back((char)c); i++; continue; }

        int len = 0;
        unsigned int cp = 0;
        if ((c & 0xE0) == 0xC0) { len = 2; cp = c & 0x1F; }
        else if ((c & 0xF0) == 0xE0) { len = 3; cp = c & 0x0F; }
        else if ((c & 0xF8) == 0xF0) { len = 4; cp = c & 0x07; }

        bool ok = (len != 0 && i + (size_t)len <= n);
        if (ok) {
            for (int k = 1; k < len; k++) {
                unsigned char cc = (unsigned char)s[i + k];
                if ((cc & 0xC0) != 0x80) { ok = false; break; }
                cp = (cp << 6) | (cc & 0x3F);
            }
        }
        if (ok) {
            if ((len == 2 && cp < 0x80) || (len == 3 && cp < 0x800) ||
                (len == 4 && cp < 0x10000) || (cp >= 0xD800 && cp <= 0xDFFF) ||
                cp > 0x10FFFF) {
                ok = false;
            }
        }

        if (ok) { o.append(s, i, (size_t)len); i += (size_t)len; continue; }

        // 非法：一个 U+FFFD，并吞掉紧随其后的续字节，避免连串替换
        o += kReplacement;
        i++;
        while (i < n && ((unsigned char)s[i] & 0xC0) == 0x80) i++;
    }
    return o;
}

static std::string JsonEscape(const std::string& s) {
    std::string o;
    o.reserve(s.size() + 16);
    for (unsigned char c : SanitizeUtf8(s)) {
        switch (c) {
            case '"':  o += "\\\""; break;
            case '\\': o += "\\\\"; break;
            case '\n': o += "\\n";  break;
            case '\r': o += "\\r";  break;
            case '\t': o += "\\t";  break;
            default:
                if (c < 0x20) { char b[8]; sprintf_s(b, "\\u%04x", c); o += b; }
                else o += (char)c;
        }
    }
    return o;
}

static bool IsElevated() {
    HANDLE tok = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &tok)) return false;
    TOKEN_ELEVATION el{};
    DWORD sz = sizeof(el);
    BOOL ok = GetTokenInformation(tok, TokenElevation, &el, sz, &sz);
    CloseHandle(tok);
    return ok && el.TokenIsElevated;
}

static std::string WinErrText(DWORD err = GetLastError()) {
    wchar_t* buf = nullptr;
    FormatMessageW(FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS,
                   nullptr, err, MAKELANGID(LANG_NEUTRAL, SUBLANG_DEFAULT), (LPWSTR)&buf, 0, nullptr);
    std::string out = buf ? ToUtf8(buf) : ("错误码 " + std::to_string(err));
    if (buf) LocalFree(buf);
    while (!out.empty() && (out.back() == '\n' || out.back() == '\r' || out.back() == ' ')) out.pop_back();
    return out.empty() ? ("错误码 " + std::to_string(err)) : out;
}

// 拼进 cmd.exe 命令行前先清洗：适配器名 / INF 名本来不该包含这些字符，
// 去掉它们可以避免 "&  |  <  >  ^  %  \" 以及换行改变命令解析（命令注入）。
static std::wstring ShellSafe(const std::wstring& s) {
    std::wstring out;
    for (wchar_t c : s) {
        if (c == L'"' || c == L'&' || c == L'|' || c == L'<' || c == L'>' ||
            c == L'^' || c == L'%' || c == L'\r' || c == L'\n' || c == L'\t') {
            continue;
        }
        out.push_back(c);
    }
    return out;
}

// 静默执行命令并捕获输出
// timeoutMs: 默认 120s；传 0 或 INFINITE 表示不超时（旧行为），供确实可能长时间运行的命令显式选择。
//   超时 -> 终止进程（含其子进程）后关闭管道与句柄，返回空串，exitCode 置为 ERROR_TIMEOUT。
static std::string RunCmd(const std::wstring& command, DWORD* exitCode = nullptr,
                          DWORD timeoutMs = 120000) {
    SECURITY_ATTRIBUTES sa{ sizeof(sa), nullptr, TRUE };
    HANDLE rd = nullptr, wr = nullptr;
    if (!CreatePipe(&rd, &wr, &sa, 0)) return "";
    SetHandleInformation(rd, HANDLE_FLAG_INHERIT, 0);

    STARTUPINFOW si{};
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_HIDE;
    si.hStdOutput = wr;
    si.hStdError = wr;
    si.hStdInput = nullptr;

    PROCESS_INFORMATION pi{};
    std::wstring cmd = L"cmd.exe /c " + command;
    std::vector<wchar_t> buf(cmd.begin(), cmd.end());
    buf.push_back(0);

    BOOL ok = CreateProcessW(nullptr, buf.data(), nullptr, nullptr, TRUE,
                             CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi);
    CloseHandle(wr);
    std::string out;
    if (!ok) { CloseHandle(rd); return ""; }

    // 放进 job（尽力而为）：超时可连同 cmd.exe 的子进程一起终止，避免孤儿进程继续持有管道写端
    HANDLE job = CreateJobObjectW(nullptr, nullptr);
    if (job) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli{};
        jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(job, JobObjectExtendedLimitInformation, &jeli, sizeof(jeli));
        if (!AssignProcessToJobObject(job, pi.hProcess)) { CloseHandle(job); job = nullptr; }
    }

    const bool useTimeout = (timeoutMs != 0 && timeoutMs != INFINITE);
    const ULONGLONG start = GetTickCount64();
    bool timedOut = false;
    char tmp[4096];

    // 读管道改为「有数据就读、没数据就看进程是否退出/超时」，否则阻塞在 ReadFile 上永远等不到超时
    for (;;) {
        DWORD avail = 0;
        bool haveData = false;
        if (PeekNamedPipe(rd, nullptr, 0, nullptr, &avail, nullptr) && avail > 0) {
            DWORD want = (avail > (DWORD)sizeof(tmp) - 1) ? (DWORD)sizeof(tmp) - 1 : avail;
            DWORD got = 0;
            if (ReadFile(rd, tmp, want, &got, nullptr) && got > 0) {
                out.append(tmp, got);
                haveData = true;
            }
        }
        if (haveData) {
            if (useTimeout && GetTickCount64() - start >= timeoutMs) { timedOut = true; break; }
            continue;
        }

        DWORD w = WaitForSingleObject(pi.hProcess, 20);
        if (w == WAIT_OBJECT_0) {
            // 子进程已退出：排空管道里剩下的输出
            for (;;) {
                DWORD left = 0;
                if (!PeekNamedPipe(rd, nullptr, 0, nullptr, &left, nullptr) || left == 0) break;
                DWORD want = (left > (DWORD)sizeof(tmp) - 1) ? (DWORD)sizeof(tmp) - 1 : left;
                DWORD got = 0;
                if (!ReadFile(rd, tmp, want, &got, nullptr) || got == 0) break;
                out.append(tmp, got);
            }
            break;
        }
        if (useTimeout && GetTickCount64() - start >= timeoutMs) { timedOut = true; break; }
    }

    if (timedOut) {
        // 先杀进程（或整个 job），再关读端，避免子进程仍持有写端导致后续读取卡住
        if (job) TerminateJobObject(job, ERROR_TIMEOUT);
        else TerminateProcess(pi.hProcess, ERROR_TIMEOUT);
        WaitForSingleObject(pi.hProcess, 5000);
        CloseHandle(rd);
        CloseHandle(pi.hProcess);
        CloseHandle(pi.hThread);
        if (job) CloseHandle(job);
        if (exitCode) *exitCode = ERROR_TIMEOUT;
        return "";
    }

    if (exitCode) { DWORD ec = 0; GetExitCodeProcess(pi.hProcess, &ec); *exitCode = ec; }
    CloseHandle(rd);
    CloseHandle(pi.hProcess);
    CloseHandle(pi.hThread);
    if (job) CloseHandle(job);
    return out;
}

// ---------- 注册表 ----------
static bool RegReadString(HKEY root, const wchar_t* sub, const wchar_t* name, std::wstring& out) {
    HKEY k = nullptr;
    if (RegOpenKeyExW(root, sub, 0, KEY_READ, &k) != ERROR_SUCCESS) return false;
    wchar_t buf[2048]; DWORD sz = sizeof(buf); DWORD type = 0;
    bool ok = RegQueryValueExW(k, name, nullptr, &type, (LPBYTE)buf, &sz) == ERROR_SUCCESS &&
              (type == REG_SZ || type == REG_EXPAND_SZ);
    if (ok) out.assign(buf, sz / sizeof(wchar_t)); 
    RegCloseKey(k);
    while (!out.empty() && out.back() == L'\0') out.pop_back();
    return ok;
}

static bool RegReadDword(HKEY root, const wchar_t* sub, const wchar_t* name, DWORD& out) {
    HKEY k = nullptr;
    if (RegOpenKeyExW(root, sub, 0, KEY_READ, &k) != ERROR_SUCCESS) return false;
    DWORD sz = sizeof(DWORD), type = 0;
    bool ok = RegQueryValueExW(k, name, nullptr, &type, (LPBYTE)&out, &sz) == ERROR_SUCCESS && type == REG_DWORD;
    RegCloseKey(k);
    return ok;
}

static bool RegWriteDword(HKEY root, const wchar_t* sub, const wchar_t* name, DWORD val) {
    HKEY k = nullptr;
    if (RegOpenKeyExW(root, sub, 0, KEY_SET_VALUE, &k) != ERROR_SUCCESS) return false;
    bool ok = RegSetValueExW(k, name, 0, REG_DWORD, (const BYTE*)&val, sizeof(val)) == ERROR_SUCCESS;
    RegCloseKey(k);
    return ok;
}

// ---------- 网络探测 ----------
static bool TcpProbe(const std::string& host, int port, int timeoutMs, int* elapsed = nullptr) {
    struct in_addr addr{};
    bool isIp = InetPtonA(AF_INET, host.c_str(), &addr) == 1;
    sockaddr_in sa{};
    sa.sin_family = AF_INET;
    sa.sin_port = htons((u_short)port);
    if (isIp) sa.sin_addr = addr;

    SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s == INVALID_SOCKET) return false;
    u_long nb = 1;
    ioctlsocket(s, FIONBIO, &nb);

    auto t0 = GetTickCount64();
    int rc = -1;
    if (!isIp) {
        addrinfo hints{};
        hints.ai_family = AF_INET;
        hints.ai_socktype = SOCK_STREAM;
        addrinfo* res = nullptr;
        if (getaddrinfo(host.c_str(), nullptr, &hints, &res) != 0 || !res) { closesocket(s); return false; }
        sa.sin_addr = ((sockaddr_in*)res->ai_addr)->sin_addr;
        freeaddrinfo(res);
    }
    connect(s, (sockaddr*)&sa, sizeof(sa));
    fd_set wf, ef;
    FD_ZERO(&wf); FD_ZERO(&ef);
    FD_SET(s, &wf); FD_SET(s, &ef);
    timeval tv{ timeoutMs / 1000, (timeoutMs % 1000) * 1000 };
    rc = select(0, nullptr, &wf, &ef, &tv);
    bool ok = false;
    if (rc > 0) {
        if (FD_ISSET(s, &wf)) { int err = 0; int len = sizeof(err); getsockopt(s, SOL_SOCKET, SO_ERROR, (char*)&err, &len); ok = (err == 0); }
    }
    if (elapsed) *elapsed = (int)(GetTickCount64() - t0);
    closesocket(s);
    return ok;
}

static bool PingHost(const std::string& ip, int timeoutMs, DWORD* rtt = nullptr) {
    struct in_addr addr{};
    if (InetPtonA(AF_INET, ip.c_str(), &addr) != 1) return false;
    HANDLE h = IcmpCreateFile();
    if (h == INVALID_HANDLE_VALUE) return false;
    char req[32] = "netrepair-probe";
    char reply[sizeof(ICMP_ECHO_REPLY) + 32 + 8]{};
    DWORD n = IcmpSendEcho(h, addr.S_un.S_addr, req, (WORD)strlen(req), nullptr,
                           reply, sizeof(reply), (DWORD)timeoutMs);
    bool ok = false;
    if (n > 0) {
        ICMP_ECHO_REPLY* r = (ICMP_ECHO_REPLY*)reply;
        ok = (r->Status == IP_SUCCESS);
        if (rtt) *rtt = r->RoundTripTime;
    }
    IcmpCloseHandle(h);
    return ok;
}

struct NetInfo {
    bool hasAdapter = false;
    std::string adapterName;
    std::string ip;
    std::string gateway;
    std::string dhcp;
    std::vector<std::string> dns;
};

static NetInfo GetNetInfo() {
    NetInfo info;
    ULONG size = 16 * 1024;
    std::vector<BYTE> buf(size);
    ULONG flags = GAA_FLAG_INCLUDE_GATEWAYS | GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST;
    ULONG ret = GetAdaptersAddresses(AF_INET, flags, nullptr, (IP_ADAPTER_ADDRESSES*)buf.data(), &size);
    if (ret == ERROR_BUFFER_OVERFLOW) {
        buf.resize(size);
        ret = GetAdaptersAddresses(AF_INET, flags, nullptr, (IP_ADAPTER_ADDRESSES*)buf.data(), &size);
    }
    if (ret != NO_ERROR) return info;

    // 在所有候选适配器中打分，选出真正的物理主网卡
    // 规则：有默认网关 +100；名称含虚拟网卡关键字扣分；隧道类型扣分
    struct Cand { IP_ADAPTER_ADDRESSES* a; int score; };
    std::vector<Cand> cands;

    for (auto* a = (IP_ADAPTER_ADDRESSES*)buf.data(); a; a = a->Next) {
        if (a->OperStatus != IfOperStatusUp) continue;
        if (a->IfType == IF_TYPE_SOFTWARE_LOOPBACK) continue;
        bool hasIpv4 = false;
        for (auto* u = a->FirstUnicastAddress; u; u = u->Next) {
            if (u->Address.lpSockaddr->sa_family == AF_INET) { hasIpv4 = true; break; }
        }
        if (!hasIpv4) continue;

        int score = 0;
        bool hasGw = false;
        for (auto* g = a->FirstGatewayAddress; g; g = g->Next) {
            if (g->Address.lpSockaddr->sa_family == AF_INET) { hasGw = true; break; }
        }
        if (hasGw) score += 100;

        std::string nm = ToUtf8(a->FriendlyName);
        std::string nmLower = nm;
        for (auto& ch : nmLower) ch = (char)tolower((unsigned char)ch);
        const char* virtuals[] = { "tailscale", "vmware", "virtualbox", "hyper-v", "vethernet",
                                   "loopback", "vpn", "tap-", "wireguard", "zerotier", "bluetooth" };
        for (auto* kw : virtuals) {
            if (nmLower.find(kw) != std::string::npos) { score -= 200; break; }
        }
        if (a->IfType == IF_TYPE_TUNNEL) score -= 100;
        if (a->IfType == IF_TYPE_ETHERNET_CSMACD || a->IfType == IF_TYPE_IEEE80211) score += 20;

        cands.push_back({ a, score });
    }

    if (cands.empty()) return info;

    std::sort(cands.begin(), cands.end(), [](const Cand& x, const Cand& y) { return x.score > y.score; });
    {
        IP_ADAPTER_ADDRESSES* a = cands.front().a;
        info.hasAdapter = true;
        info.adapterName = ToUtf8(a->FriendlyName);
        for (auto* u = a->FirstUnicastAddress; u; u = u->Next) {
            if (u->Address.lpSockaddr->sa_family != AF_INET) continue;
            char ipbuf[64]{};
            inet_ntop(AF_INET, &((sockaddr_in*)u->Address.lpSockaddr)->sin_addr, ipbuf, sizeof(ipbuf));
            info.ip = ipbuf;
            break;
        }
        for (auto* g = a->FirstGatewayAddress; g; g = g->Next) {
            if (g->Address.lpSockaddr->sa_family != AF_INET) continue;
            char gbuf[64]{};
            inet_ntop(AF_INET, &((sockaddr_in*)g->Address.lpSockaddr)->sin_addr, gbuf, sizeof(gbuf));
            info.gateway = gbuf;
            break;
        }
        for (auto* d = a->FirstDnsServerAddress; d; d = d->Next) {
            if (d->Address.lpSockaddr->sa_family != AF_INET) continue;
            char dbuf[64]{};
            inet_ntop(AF_INET, &((sockaddr_in*)d->Address.lpSockaddr)->sin_addr, dbuf, sizeof(dbuf));
            info.dns.push_back(dbuf);
        }
    }
    return info;
}

// ---------- hosts 分析 ----------
struct HostsInfo {
    bool exists = false;
    int activeEntries = 0;
    int tailscaleEntries = 0;
    int suspiciousEntries = 0;
    std::vector<std::string> samples;
    std::string lastWrite;
};

static HostsInfo AnalyzeHosts() {
    HostsInfo hi;
    wchar_t win[MAX_PATH]{};
    GetWindowsDirectoryW(win, MAX_PATH);
    std::wstring path = std::wstring(win) + L"\\System32\\drivers\\etc\\hosts";

    WIN32_FILE_ATTRIBUTE_DATA fad{};
    if (GetFileAttributesExW(path.c_str(), GetFileExInfoStandard, &fad)) {
        hi.exists = true;
        FILETIME ft = fad.ftLastWriteTime, ftLocal{};
        FileTimeToLocalFileTime(&ft, &ftLocal);
        SYSTEMTIME st{}; FileTimeToSystemTime(&ftLocal, &st);
        char b[64];
        sprintf_s(b, "%04d-%02d-%02d %02d:%02d", st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute);
        hi.lastWrite = b;
    }
    if (!hi.exists) return hi;

    std::ifstream f(path);
    if (!f) return hi;
    std::string line;
    bool inTailscale = false;
    while (std::getline(f, line)) {
        while (!line.empty() && (line.back() == '\r' || line.back() == ' ')) line.pop_back();
        std::string lower = line;
        for (auto& c : lower) c = (char)tolower((unsigned char)c);

        if (lower.find("tailscalehostssectionstart") != std::string::npos) { inTailscale = true; continue; }
        if (lower.find("tailscalehostssectionend") != std::string::npos) { inTailscale = false; continue; }

        size_t p = line.find_first_not_of(" \t");
        if (p == std::string::npos) continue;
        if (line[p] == '#') continue;

        hi.activeEntries++;
        if (inTailscale) hi.tailscaleEntries++;
        else {
            hi.suspiciousEntries++;
            if (hi.samples.size() < 3) hi.samples.push_back(line);
        }
    }
    return hi;
}

// ---------- 检查项 ----------
struct Check {
    std::string id, name, status, detail, fixLabel;
    bool fixable = false;
};

static std::vector<Check> DoScan() {
    std::vector<Check> v;
    NetInfo ni = GetNetInfo();

    // 1 网卡
    Check c1{ "adapter", "网络适配器", "ok", "", "" };
    if (ni.hasAdapter) {
        c1.status = "ok";
        c1.detail = ni.adapterName + "  " + ni.ip;
    } else {
        c1.status = "err";
        c1.detail = "没有处于连接状态的网络适配器";
    }
    v.push_back(c1);

    // 2 网关
    Check c2{ "gateway", "局域网网关", "ok", "", "" };
    if (!ni.gateway.empty()) {
        DWORD rtt = 0;
        if (PingHost(ni.gateway, 1200, &rtt)) { c2.status = "ok"; c2.detail = ni.gateway + "  延迟 " + std::to_string(rtt) + "ms"; }
        else { c2.status = "err"; c2.detail = "网关 " + ni.gateway + " 无响应（可能是网线/路由器问题）"; c2.fixable = true; c2.fixLabel = "重连网卡"; }
    } else { c2.status = "warn"; c2.detail = "未获取到默认网关"; c2.fixable = true; c2.fixLabel = "重新获取IP"; }
    v.push_back(c2);

    // 3 DNS
    Check c3{ "dns", "域名解析", "ok", "", "刷新DNS缓存" };
    {
        auto t0 = GetTickCount64();
        addrinfo hints{}; hints.ai_family = AF_INET; hints.ai_socktype = SOCK_STREAM;
        addrinfo* res = nullptr;
        int rc = getaddrinfo("www.baidu.com", "443", &hints, &res);
        DWORD ms = (DWORD)(GetTickCount64() - t0);
        if (rc == 0 && res) {
            char ipb[64]{}; inet_ntop(AF_INET, &((sockaddr_in*)res->ai_addr)->sin_addr, ipb, sizeof(ipb));
            c3.status = ms > 800 ? "warn" : "ok";
            c3.detail = std::string("www.baidu.com → ") + ipb + "  " + std::to_string(ms) + "ms";
            freeaddrinfo(res);
        } else {
            c3.status = "err";
            c3.detail = "域名解析失败（DNS 服务器可能不可用）";
            c3.fixable = true;
        }
        if (!ni.dns.empty()) c3.detail += "  [DNS " + ni.dns[0] + "]";
    }
    v.push_back(c3);

    // 4 外网
    Check c4{ "internet", "外网连通", "ok", "", "" };
    {
        int el = 0;
        if (TcpProbe("223.5.5.5", 443, 2000, &el)) { c4.status = "ok"; c4.detail = "223.5.5.5:443 可达  " + std::to_string(el) + "ms"; }
        else { c4.status = "err"; c4.detail = "外网不通（上游线路或运营商问题）"; }
    }
    v.push_back(c4);

    // 5 系统代理（最常见的"浏览器配置问题"）
    Check c5{ "proxy", "浏览器代理配置", "ok", "", "关闭无效代理" };
    {
        const wchar_t* sub = L"Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
        DWORD enable = 0;
        std::wstring server;
        RegReadDword(HKEY_CURRENT_USER, sub, L"ProxyEnable", enable);
        RegReadString(HKEY_CURRENT_USER, sub, L"ProxyServer", server);
        if (enable) {
            std::string s = ToUtf8(server);
            std::string host = s; int port = 0;
            size_t colon = s.find_last_of(':');
            if (colon != std::string::npos) { host = s.substr(0, colon); port = atoi(s.c_str() + colon + 1); }
            bool alive = (port > 0) && TcpProbe(host, port, 800);
            if (alive) { c5.status = "ok"; c5.detail = "代理已启用 → " + s + "（进程在运行）"; c5.fixable = false; }
            else {
                c5.status = "err";
                c5.detail = "代理已启用 → " + s + "，但该端口没有程序监听（这会导致浏览器打不开网页）";
                c5.fixable = true;
            }
        } else {
            c5.status = "ok"; c5.detail = "未启用系统代理（直连）"; c5.fixable = false;
        }
    }
    v.push_back(c5);

    // 6 hosts
    Check c6{ "hosts", "hosts 文件", "ok", "", "清理异常条目" };
    {
        HostsInfo h = AnalyzeHosts();
        if (!h.exists) { c6.status = "warn"; c6.detail = "hosts 文件不存在"; }
        else if (h.suspiciousEntries > 0) {
            c6.status = "warn";
            c6.detail = "发现 " + std::to_string(h.suspiciousEntries) + " 条自定义映射";
            for (auto& s : h.samples) c6.detail += "  [" + s + "]";
            c6.fixable = true;
        } else if (h.tailscaleEntries > 0) {
            c6.status = "ok";
            c6.detail = "仅含 Tailscale 自动生成的 " + std::to_string(h.tailscaleEntries) + " 条记录（正常）";
            c6.fixable = false;
        } else {
            c6.status = "ok"; c6.detail = "无自定义映射，结构正常"; c6.fixable = false;
        }
        if (!h.lastWrite.empty()) c6.detail += "  更新于 " + h.lastWrite;
    }
    v.push_back(c6);

    // 7 Winsock / LSP
    Check c7{ "winsock", "Winsock 协议栈", "ok", "", "重置协议栈" };
    {
        HKEY k = nullptr;
        int count = 0;
        if (RegOpenKeyExW(HKEY_LOCAL_MACHINE,
            L"SYSTEM\\CurrentControlSet\\Services\\WinSock2\\Parameters\\Protocol_Catalog9\\Catalog_Entries",
            0, KEY_READ, &k) == ERROR_SUCCESS) {
            DWORD sub = 0, maxSub = 0, maxClass = 0, maxName = 0;
            RegQueryInfoKeyW(k, nullptr, nullptr, nullptr, &sub, &maxSub, &maxClass, nullptr, &maxName, nullptr, nullptr, nullptr);
            count = (int)sub;
            RegCloseKey(k);
        }
        if (count <= 0) { c7.status = "err"; c7.detail = "Winsock 目录异常（协议栈可能损坏）"; c7.fixable = true; }
        else {
            c7.status = "ok";
            c7.detail = "协议目录 " + std::to_string(count) + " 项，结构正常";
            c7.fixable = false;
        }
    }
    v.push_back(c7);

    return v;
}

// ---------- 修复动作 ----------
static bool FixProxy(std::string& msg) {
    const wchar_t* sub = L"Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
    if (RegWriteDword(HKEY_CURRENT_USER, sub, L"ProxyEnable", 0)) {
        msg = "已关闭系统代理，浏览器恢复直连";
        RunCmd(L"ipconfig /flushdns >nul 2>&1");
        return true;
    }
    msg = "写入注册表失败：" + WinErrText();
    return false;
}

static bool FixHosts(std::string& msg) {
    wchar_t win[MAX_PATH]{};
    GetWindowsDirectoryW(win, MAX_PATH);
    std::wstring dir = std::wstring(win) + L"\\System32\\drivers\\etc";
    std::wstring path = dir + L"\\hosts";

    // 备份
    time_t now = time(nullptr);
    tm t{}; localtime_s(&t, &now);
    wchar_t ts[32]{};
    wcsftime(ts, 32, L"%Y%m%d%H%M%S", &t);
    std::wstring bak = path + L".netrepair." + ts;
    if (!CopyFileW(path.c_str(), bak.c_str(), FALSE)) {
        msg = "备份 hosts 失败：" + WinErrText();
        return false;
    }

    // 保留 Tailscale 段，清掉其它自定义映射
    std::ifstream in(path);
    std::vector<std::string> keep;
    std::string line;
    bool inTs = false;
    int removed = 0;
    while (std::getline(in, line)) {
        std::string lower = line;
        for (auto& c : lower) c = (char)tolower((unsigned char)c);
        if (lower.find("tailscalehostssectionstart") != std::string::npos) inTs = true;
        if (lower.find("tailscalehostssectionend") != std::string::npos) { keep.push_back(line); inTs = false; continue; }

        size_t p = line.find_first_not_of(" \t");
        bool isEntry = (p != std::string::npos && line[p] != '#');
        if (isEntry && !inTs) { removed++; continue; }
        keep.push_back(line);
    }
    in.close();

    // 写默认头 + 保留内容
    std::ofstream out(path, std::ios::trunc | std::ios::binary);
    if (!out) { msg = "写入 hosts 失败（权限不足）"; return false; }
    out << "# Copyright (c) 1993-2009 Microsoft Corp.\n";
    out << "#\n";
    out << "# 此文件由 NetRepair 整理，原始文件已备份为:\n";
    out << "# " << ToUtf8(bak) << "\n#\n";
    out << "# localhost 由 DNS 自行处理\n# 127.0.0.1 localhost\n# ::1 localhost\n";
    for (auto& l : keep) out << l << "\n";
    out.close();

    msg = "已清理 " + std::to_string(removed) + " 条异常映射，Tailscale 记录已保留";
    RunCmd(L"ipconfig /flushdns >nul 2>&1");
    return true;
}

static bool FixDns(std::string& msg) {
    RunCmd(L"ipconfig /flushdns >nul 2>&1");
    RunCmd(L"ipconfig /registerdns >nul 2>&1");
    msg = "DNS 缓存已刷新";
    return true;
}

static bool FixWinsock(std::string& msg) {
    DWORD ec = 0;
    RunCmd(L"netsh winsock reset >nul 2>&1", &ec);
    if (ec == 0) { msg = "Winsock 已重置（重启后完全生效）"; return true; }
    msg = "重置失败，错误码 " + std::to_string(ec);
    return false;
}

static bool FixAdapter(std::string& msg) {
    DWORD ec = 0;
    NetInfo ni = GetNetInfo();
    std::string name = ni.adapterName.empty() ? "以太网" : ni.adapterName;
    std::wstring wn = ToWide(name);

    // 安全策略：绝不禁用网卡（历史版本先禁用后启用，进程中断会导致断网）
    RunCmd(L"netsh interface set interface name=\"" + ShellSafe(wn) + L"\" admin=enabled >nul 2>&1");
    RunCmd(L"ipconfig /flushdns >nul 2>&1");
    RunCmd(L"ipconfig /release >nul 2>&1");
    Sleep(400);
    RunCmd(L"ipconfig /renew >nul 2>&1", &ec);
    Sleep(800);
    RunCmd(L"ipconfig /renew >nul 2>&1");
    msg = "网卡 " + name + " 已启用并重新获取 IP（不再执行禁用操作）";
    return true;
}

static bool RunFix(const std::string& id, std::string& msg) {
    if (id == "proxy")   return FixProxy(msg);
    if (id == "hosts")   return FixHosts(msg);
    if (id == "dns")     return FixDns(msg);
    if (id == "winsock") return FixWinsock(msg);
    if (id == "adapter" || id == "gateway") return FixAdapter(msg);
    msg = "未知的修复项: " + id;
    return false;
}

// ---------- 垃圾清理 ----------
static bool g_progress = false;
static int g_done = 0;
static int g_total = 1;
static std::string g_curLabel;

static void EmitProgress(int done, int total, const std::string& label) {
    g_done = done; g_total = total; g_curLabel = label;
    if (!g_progress) return;
    std::cout << "PROGRESS|" << done << "|" << total << "|" << label << std::endl;
    std::cout.flush();
}

struct CleanItem {
    std::string id;
    std::string name;
    std::string note;
    std::string safety;                 // safe | careful
    std::string action;                 // 非空表示特殊动作
    std::vector<std::wstring> dirs;
    std::vector<std::wstring> files;    // 单个文件（如 MEMORY.DMP）
    std::vector<std::string> exts;
    bool skipRecent = false;            // 跳过最近 60 分钟
    int olderThanDays = 0;              // >0 时只删更早的文件
    bool recycleBin = false;
    bool hibernation = false;
    bool sizeUnknown = false;           // 大小无法预估（DISM/还原点）
    bool present = false;
    unsigned long long bytes = 0;
    unsigned long long lastFreed = 0;
    int count = 0;
};

static std::wstring ExpandEnvW(const wchar_t* name) {
    wchar_t buf[1024]{};
    DWORD n = ExpandEnvironmentStringsW(name, buf, 1024);
    if (n == 0 || n > 1024) return L"";
    return buf;
}

static std::string ExtOf(const std::wstring& file) {
    size_t p = file.find_last_of(L'.');
    if (p == std::wstring::npos) return "";
    std::string e = ToUtf8(file.substr(p + 1));
    for (auto& c : e) c = (char)tolower((unsigned char)c);
    return e;
}

static bool ExtAllowed(const std::wstring& file, const std::vector<std::string>& exts) {
    if (exts.empty()) return true;
    std::string e = ExtOf(file);
    for (auto& x : exts) if (x == e) return true;
    return false;
}

static bool IsWithinMinutes(const FILETIME& ft, int minutes) {
    ULARGE_INTEGER u{}; u.LowPart = ft.dwLowDateTime; u.HighPart = ft.dwHighDateTime;
    FILETIME nowFt{}; GetSystemTimeAsFileTime(&nowFt);
    ULARGE_INTEGER now{}; now.LowPart = nowFt.dwLowDateTime; now.HighPart = nowFt.dwHighDateTime;
    unsigned long long gap = (now.QuadPart > u.QuadPart) ? (now.QuadPart - u.QuadPart) : 0;
    return gap < (unsigned long long)minutes * 60ULL * 10000000ULL;
}

static bool IsOlderThanDays(const FILETIME& ft, int days) {
    ULARGE_INTEGER u{}; u.LowPart = ft.dwLowDateTime; u.HighPart = ft.dwHighDateTime;
    FILETIME nowFt{}; GetSystemTimeAsFileTime(&nowFt);
    ULARGE_INTEGER now{}; now.LowPart = nowFt.dwLowDateTime; now.HighPart = nowFt.dwHighDateTime;
    unsigned long long gap = (now.QuadPart > u.QuadPart) ? (now.QuadPart - u.QuadPart) : 0;
    return gap > (unsigned long long)days * 24ULL * 3600ULL * 10000000ULL;
}

static std::vector<std::wstring> SubDirs(const std::wstring& dir) {
    std::vector<std::wstring> v;
    std::wstring pat = dir + L"\\*";
    WIN32_FIND_DATAW fd{};
    HANDLE h = FindFirstFileW(pat.c_str(), &fd);
    if (h == INVALID_HANDLE_VALUE) return v;
    do {
        if (!(fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) continue;
        if (!wcscmp(fd.cFileName, L".") || !wcscmp(fd.cFileName, L"..")) continue;
        v.push_back(dir + L"\\" + fd.cFileName);
    } while (FindNextFileW(h, &fd));
    FindClose(h);
    return v;
}

static void WalkSize(const std::wstring& dir, const std::vector<std::string>& exts,
                     unsigned long long& bytes, int& count, int depth = 0) {
    if (depth > 24) return;
    std::wstring pattern = dir + L"\\*";
    WIN32_FIND_DATAW fd{};
    HANDLE h = FindFirstFileExW(pattern.c_str(), FindExInfoBasic, &fd, FindExSearchNameMatch,
                                nullptr, FIND_FIRST_EX_LARGE_FETCH);
    if (h == INVALID_HANDLE_VALUE) return;
    do {
        if (!wcscmp(fd.cFileName, L".") || !wcscmp(fd.cFileName, L"..")) continue;
        std::wstring full = dir + L"\\" + fd.cFileName;
        if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
            if (fd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) continue;
            WalkSize(full, exts, bytes, count, depth + 1);
        } else {
            if (!ExtAllowed(full, exts)) continue;
            bytes += ((unsigned long long)fd.nFileSizeHigh << 32) | fd.nFileSizeLow;
            count++;
            if (g_progress && count > 0 && (count % 2000) == 0) {
                std::cout << "PROGRESS|" << g_done << "|" << g_total << "|"
                          << g_curLabel << " · 已扫描 " << count << " 个文件" << std::endl;
                std::cout.flush();
            }
        }
    } while (FindNextFileW(h, &fd));
    FindClose(h);
}

static void DeleteContents(const std::wstring& dir, const std::vector<std::string>& exts,
                           bool skipRecent, int olderThanDays,
                           unsigned long long& freed, int& removed, int& skipped,
                           int depth = 0) {
    if (depth > 24) return;
    std::wstring pattern = dir + L"\\*";
    WIN32_FIND_DATAW fd{};
    HANDLE h = FindFirstFileW(pattern.c_str(), &fd);
    if (h == INVALID_HANDLE_VALUE) return;
    do {
        if (!wcscmp(fd.cFileName, L".") || !wcscmp(fd.cFileName, L"..")) continue;
        std::wstring full = dir + L"\\" + fd.cFileName;
        bool isDir = (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
        bool isLink = (fd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;

        if (isDir && !isLink) {
            DeleteContents(full, exts, skipRecent, olderThanDays, freed, removed, skipped, depth + 1);
            RemoveDirectoryW(full.c_str());
        } else if (!isDir) {
            if (!ExtAllowed(full, exts)) continue;
            if (skipRecent && IsWithinMinutes(fd.ftLastWriteTime, 60)) { skipped++; continue; }
            if (olderThanDays > 0 && !IsOlderThanDays(fd.ftLastWriteTime, olderThanDays)) { skipped++; continue; }
            unsigned long long sz = ((unsigned long long)fd.nFileSizeHigh << 32) | fd.nFileSizeLow;
            SetFileAttributesW(full.c_str(), FILE_ATTRIBUTE_NORMAL);
            if (DeleteFileW(full.c_str())) { freed += sz; removed++; }
            else skipped++;
        }
    } while (FindNextFileW(h, &fd));
    FindClose(h);
}

static unsigned long long RecycleBinBytes() {
    unsigned long long total = 0; int c = 0;
    for (wchar_t d = L'C'; d <= L'Z'; d++) {
        std::wstring p = std::wstring(1, d) + L":\\$Recycle.Bin";
        if (GetFileAttributesW(p.c_str()) == INVALID_FILE_ATTRIBUTES) continue;
        WalkSize(p, {}, total, c);
    }
    return total;
}

static bool ReadWinSxSCache(unsigned long long& bytes);

static unsigned long long FreeBytesC() {
    ULARGE_INTEGER f{};
    if (!GetDiskFreeSpaceExW(L"C:\\", nullptr, nullptr, &f)) return 0;
    return f.QuadPart;
}

// ---------- 驱动包解析 ----------
struct DrvPkg {
    std::string inf, orig, provider, cls, ver;
    int key = 0;
};

static std::string Trim(const std::string& s) {
    size_t a = s.find_first_not_of(" \t\r\n");
    if (a == std::string::npos) return "";
    size_t b = s.find_last_not_of(" \t\r\n");
    return s.substr(a, b - a + 1);
}

static int ParseVerKey(const std::string& v) {
    int m = 0, d = 0, y = 0;
    if (sscanf_s(v.c_str(), "%d/%d/%d", &m, &d, &y) == 3) return y * 10000 + m * 100 + d;
    if (sscanf_s(v.c_str(), "%d-%d-%d", &m, &d, &y) == 3) return y * 10000 + m * 100 + d;
    return 0;
}

static std::vector<DrvPkg> EnumDrivers() {
    std::vector<DrvPkg> v;
    std::string out = RunCmd(L"pnputil /enum-drivers");
    if (out.empty()) return v;

    std::istringstream is(out);
    std::string line;
    DrvPkg cur;
    bool started = false;
    auto flush = [&]() {
        if (started && !cur.inf.empty()) { cur.key = ParseVerKey(cur.ver); v.push_back(cur); }
        cur = DrvPkg(); started = false;
    };
    while (std::getline(is, line)) {
        std::string t = Trim(line);
        if (t.empty()) continue;
        auto take = [&](const char* zh, const char* en) -> bool {
            size_t pz = t.find(zh), pe = t.find(en);
            if (pz != std::string::npos) { return true; }
            if (pe != std::string::npos) { return true; }
            return false;
        };
        auto val = [&](size_t skip) { return Trim(t.substr(skip)); };

        if (t.find("发布名称") != std::string::npos || t.find("Published Name") != std::string::npos) {
            flush();
            size_t p = t.find(':');
            cur.inf = (p == std::string::npos) ? "" : Trim(t.substr(p + 1));
            started = true;
        } else if (t.find("原始名称") != std::string::npos || t.find("Original Name") != std::string::npos) {
            size_t p = t.find(':'); cur.orig = (p == std::string::npos) ? "" : Trim(t.substr(p + 1));
        } else if (t.find("提供程序名称") != std::string::npos || t.find("Provider Name") != std::string::npos) {
            size_t p = t.find(':'); cur.provider = (p == std::string::npos) ? "" : Trim(t.substr(p + 1));
        } else if (t.find("类名称") != std::string::npos || t.find("Class Name") != std::string::npos) {
            size_t p = t.find(':'); cur.cls = (p == std::string::npos) ? "" : Trim(t.substr(p + 1));
        } else if (t.find("驱动程序版本") != std::string::npos || t.find("Driver Version") != std::string::npos) {
            size_t p = t.find(':'); cur.ver = (p == std::string::npos) ? "" : Trim(t.substr(p + 1));
        }
    }
    flush();
    return v;
}

// 找出某 INF 对应在 DriverStore 的占用
static unsigned long long DriverStoreSizeOf(const std::string& origInf) {
    if (origInf.empty()) return 0;
    std::wstring base = ToWide(origInf);
    size_t dot = base.find_last_of(L'.');
    if (dot != std::wstring::npos) base = base.substr(0, dot);
    std::wstring repo = L"C:\\Windows\\System32\\DriverStore\\FileRepository";
    unsigned long long total = 0;
    for (auto& d : SubDirs(repo)) {
        std::wstring nm = d.substr(d.find_last_of(L'\\') + 1);
        std::wstring nmLower = nm;
        for (auto& ch : nmLower) ch = towlower(ch);
        if (nmLower.rfind(base, 0) == 0) {
            int c = 0;
            WalkSize(d, {}, total, c);
        }
    }
    return total;
}

// 旧版驱动 = 同 provider+class+原始INF 下，版本非最新的那些
struct DriverPlan {
    std::vector<std::string> oldInfs;
    unsigned long long bytes = 0;
    int total = 0;
    int oldCount = 0;
};

static DriverPlan PlanDrivers() {
    DriverPlan plan;
    auto pkgs = EnumDrivers();
    plan.total = (int)pkgs.size();
    if (pkgs.empty()) return plan;

    std::map<std::string, std::vector<int>> groups;
    for (int i = 0; i < (int)pkgs.size(); i++) {
        std::string key = pkgs[i].provider + "|" + pkgs[i].cls + "|" + pkgs[i].orig;
        groups[key].push_back(i);
    }
    for (auto& kv : groups) {
        auto& idxs = kv.second;
        if (idxs.size() < 2) continue;
        int best = idxs[0];
        for (int i : idxs) if (pkgs[i].key > pkgs[best].key) best = i;
        for (int i : idxs) {
            if (i == best) continue;
            plan.oldInfs.push_back(pkgs[i].inf);
            plan.bytes += DriverStoreSizeOf(pkgs[i].orig);
        }
    }
    plan.oldCount = (int)plan.oldInfs.size();
    return plan;
}

// ---------- 用户配置文件枚举 ----------
struct ProfileInfo {
    std::wstring path;
    std::wstring sid;
    bool loaded = false;
};

static std::vector<ProfileInfo> EnumProfiles() {
    std::vector<ProfileInfo> out;
    HKEY root = nullptr;
    if (RegOpenKeyExW(HKEY_LOCAL_MACHINE,
            L"SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList",
            0, KEY_READ, &root) != ERROR_SUCCESS) return out;

    DWORD idx = 0;
    wchar_t name[256];
    while (true) {
        DWORD cch = 256;
        if (RegEnumKeyExW(root, idx++, name, &cch, nullptr, nullptr, nullptr, nullptr) != ERROR_SUCCESS) break;

        std::wstring sub = L"SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList\\" + std::wstring(name);
        HKEY pk = nullptr;
        if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, sub.c_str(), 0, KEY_READ, &pk) != ERROR_SUCCESS) continue;

        wchar_t path[1024]{};
        DWORD sz = sizeof(path), type = 0;
        bool ok = RegQueryValueExW(pk, L"ProfileImagePath", nullptr, &type, (LPBYTE)path, &sz) == ERROR_SUCCESS;

        DWORD state = 0, ssz = sizeof(state);
        RegQueryValueExW(pk, L"State", nullptr, &type, (LPBYTE)&state, &ssz);
        RegCloseKey(pk);
        if (!ok) continue;

        ProfileInfo pi;
        pi.path = path;
        pi.sid = name;
        // State 低两位：0x1=已加载，0x2=系统特殊配置
        pi.loaded = (state & 0x0003) != 0;
        out.push_back(pi);
    }
    RegCloseKey(root);
    return out;
}

// 可作为“闲置配置”清理的候选：位于 C:\Users 下、非当前用户、未加载、非 Public/Default，
// 且 NTUSER.DAT 超过 30 天没更新。旧实现只看“未加载”，会把刚注销的同事也算闲置 → 直接删掉别人的文档。
static std::vector<ProfileInfo> IdleProfiles() {
    std::vector<ProfileInfo> out;
    std::wstring current = ExpandEnvW(L"%USERPROFILE%");
    for (auto& c : current) c = towlower(c);

    for (auto& p : EnumProfiles()) {
        if (p.loaded) continue;
        std::wstring lower = p.path;
        for (auto& c : lower) c = towlower(c);
        if (lower == current) continue;
        if (lower.rfind(L"c:\\users\\", 0) != 0) continue;

        std::wstring base = lower.substr(9);  // 去掉 "c:\users\"
        if (base.empty()) continue;
        if (base == L"public" || base == L"default" || base == L"default user" ||
            base == L"all users" || base.rfind(L"defaultuser", 0) == 0) continue;

        if (GetFileAttributesW(p.path.c_str()) == INVALID_FILE_ATTRIBUTES) continue;

        // 闲置判定：NTUSER.DAT 最后写入超过 30 天；读不到就跳过（宁可不清）
        WIN32_FILE_ATTRIBUTE_DATA dat{};
        std::wstring hive = p.path + L"\\NTUSER.DAT";
        if (!GetFileAttributesExW(hive.c_str(), GetFileExInfoStandard, &dat)) continue;
        if (!IsOlderThanDays(dat.ftLastWriteTime, 30)) continue;

        out.push_back(p);
    }
    return out;
}

// ---------- 构造清理项 ----------
static std::vector<CleanItem> BuildCleanItems() {
    std::vector<CleanItem> v;
    auto add = [&](const char* id, const char* name, const char* note, const char* safety,
                   std::vector<std::wstring> dirs) {
        CleanItem it;
        it.id = id; it.name = name; it.note = note; it.safety = safety;
        it.dirs = std::move(dirs);
        v.push_back(it);
    };
    auto addAction = [&](const char* id, const char* name, const char* note, const char* safety,
                         const char* action, bool unknown) {
        CleanItem it;
        it.id = id; it.name = name; it.note = note; it.safety = safety;
        it.action = action; it.sizeUnknown = unknown;
        v.push_back(it);
    };

    // ---------- 临时文件 ----------
    add("temp-user", "用户临时文件", "程序运行产生的临时文件，可安全删除", "safe",
        { ExpandEnvW(L"%TEMP%") });

    add("temp-win", "系统临时文件", "Windows\\Temp 下的临时文件", "safe",
        { L"C:\\Windows\\Temp" });

    add("wu-cache", "Windows 更新缓存", "已下载的更新安装包，删除后不影响已装更新", "safe",
        { L"C:\\Windows\\SoftwareDistribution\\Download" });

    add("do-cache", "更新传递优化缓存", "P2P 更新分发缓存", "safe",
        { L"C:\\Windows\\SoftwareDistribution\\DeliveryOptimization" });

    add("win-logs", "系统日志", "Windows\\Logs 下的诊断日志", "safe",
        { L"C:\\Windows\\Logs" });

    add("prefetch", "Windows 预读文件", "加速程序启动的预读缓存，删除后自动重建", "safe",
        { L"C:\\Windows\\Prefetch" });

    addAction("eventlogs", "系统事件日志", "应用/系统事件日志，清空后不影响运行", "safe", "eventlogs", false);

    add("dumps", "崩溃转储与错误报告", "程序崩溃生成的 dump 与错误报告", "safe",
        { ExpandEnvW(L"%LOCALAPPDATA%\\CrashDumps"),
          L"C:\\ProgramData\\Microsoft\\Windows\\WER\\ReportQueue",
          L"C:\\ProgramData\\Microsoft\\Windows\\WER\\ReportArchive",
          L"C:\\Windows\\Minidump" });

    {
        CleanItem it;
        it.id = "recycle-bin"; it.name = "回收站";
        it.note = "所有磁盘回收站中的文件"; it.safety = "safe";
        it.recycleBin = true;
        v.push_back(it);
    }

    // ---------- 浏览器 ----------
    {
        CleanItem it;
        it.id = "browser-cache"; it.name = "浏览器网页缓存";
        it.note = "Chrome / Edge 的网页缓存，不影响书签与登录"; it.safety = "safe";
        const wchar_t* bases[] = {
            L"%LOCALAPPDATA%\\Google\\Chrome\\User Data",
            L"%LOCALAPPDATA%\\Microsoft\\Edge\\User Data",
            L"%LOCALAPPDATA%\\BraveSoftware\\Brave-Browser\\User Data",
            L"%LOCALAPPDATA%\\360Chrome\\Chrome\\User Data"
        };
        for (auto* b : bases) {
            std::wstring base = ExpandEnvW(b);
            if (base.empty()) continue;
            for (auto& prof : SubDirs(base)) {
                it.dirs.push_back(prof + L"\\Cache");
                it.dirs.push_back(prof + L"\\Code Cache");
                it.dirs.push_back(prof + L"\\GPUCache");
                it.dirs.push_back(prof + L"\\Service Worker\\CacheStorage");
            }
        }
        v.push_back(it);
    }

    {
        CleanItem it;
        it.id = "browser-shader"; it.name = "浏览器着色器缓存";
        it.note = "GPU 着色器缓存，删除后首次渲染稍慢"; it.safety = "safe";
        const wchar_t* bases[] = {
            L"%LOCALAPPDATA%\\Google\\Chrome\\User Data",
            L"%LOCALAPPDATA%\\Microsoft\\Edge\\User Data"
        };
        for (auto* b : bases) {
            std::wstring base = ExpandEnvW(b);
            if (base.empty()) continue;
            for (auto& prof : SubDirs(base)) {
                it.dirs.push_back(prof + L"\\ShaderCache");
                it.dirs.push_back(prof + L"\\GrShaderCache");
                it.dirs.push_back(prof + L"\\DawnCache");
                it.dirs.push_back(prof + L"\\GraphiteDawnCache");
            }
        }
        v.push_back(it);
    }

    add("d3d-cache", "DirectX 着色器缓存", "图形程序的着色器缓存，会自动重建", "safe",
        { ExpandEnvW(L"%LOCALAPPDATA%\\D3DSCache") });

    // ---------- 开发工具缓存 ----------
    add("pip-cache", "Python pip 缓存", "pip 下载的 wheel 包缓存", "safe",
        { ExpandEnvW(L"%LOCALAPPDATA%\\pip\\cache") });

    add("npm-cache", "Node npm 缓存", "npm 包缓存，下次安装会重新下载", "safe",
        { ExpandEnvW(L"%LOCALAPPDATA%\\npm-cache") });

    add("js-cache", "Yarn / pnpm 缓存", "前端包管理器缓存", "safe",
        { ExpandEnvW(L"%LOCALAPPDATA%\\Yarn\\Cache"),
          ExpandEnvW(L"%LOCALAPPDATA%\\pnpm-store"),
          ExpandEnvW(L"%LOCALAPPDATA%\\pnpm\\store") });

    add("dotnet-cache", ".NET / NuGet 缓存", "NuGet 包与临时编译缓存", "safe",
        { ExpandEnvW(L"%USERPROFILE%\\.nuget\\packages"),
          ExpandEnvW(L"%LOCALAPPDATA%\\NuGet\\Cache"),
          ExpandEnvW(L"%LOCALAPPDATA%\\Temp\\NuGetScratch") });

    add("jvm-cache", "Gradle / Maven 缓存", "Java 构建工具依赖缓存，会重新下载", "safe",
        { ExpandEnvW(L"%USERPROFILE%\\.gradle\\caches"),
          ExpandEnvW(L"%USERPROFILE%\\.m2\\repository") });

    add("go-cache", "Go 模块缓存", "Go module 与构建缓存", "safe",
        { ExpandEnvW(L"%USERPROFILE%\\go\\pkg\\mod"),
          ExpandEnvW(L"%LOCALAPPDATA%\\go-build") });

    add("dev-cache", "运行时与构建缓存", "Codex / Electron / Playwright 等运行时缓存", "safe",
        { ExpandEnvW(L"%USERPROFILE%\\.cache\\codex-runtimes"),
          ExpandEnvW(L"%LOCALAPPDATA%\\electron\\Cache"),
          ExpandEnvW(L"%LOCALAPPDATA%\\electron-builder\\Cache"),
          ExpandEnvW(L"%LOCALAPPDATA%\\ms-playwright") });

    // ---------- 应用数据 ----------
    {
        CleanItem it;
        it.id = "updater-leftovers"; it.name = "应用更新残留包";
        it.note = "各软件 updater 目录里已装完的安装包"; it.safety = "safe";
        it.exts = { "exe", "zip", "7z", "blockmap" };
        std::wstring la = ExpandEnvW(L"%LOCALAPPDATA%");
        if (!la.empty()) {
            for (auto& d : SubDirs(la)) {
                std::wstring nm = d.substr(d.find_last_of(L'\\') + 1);
                std::string nml = ToUtf8(nm);
                for (auto& c : nml) c = (char)tolower((unsigned char)c);
                if (nml.find("updater") != std::string::npos || nml.find("-update") != std::string::npos)
                    it.dirs.push_back(d);
            }
        }
        v.push_back(it);
    }

    {
        CleanItem it;
        it.id = "wps-backup"; it.name = "WPS 自动备份";
        it.note = "文档自动备份副本，只删 7 天前的，保留近期恢复点"; it.safety = "safe";
        it.olderThanDays = 7;
        it.dirs.push_back(ExpandEnvW(L"%APPDATA%\\kingsoft\\office6\\backup"));
        v.push_back(it);
    }

    add("wps-cloud-cache", "WPS 云盘本地缓存", "云盘占位符临时数据，不影响云端文件", "safe",
        { ExpandEnvW(L"%LOCALAPPDATA%\\kingsoft\\wpscloudsvr\\cache"),
          ExpandEnvW(L"%APPDATA%\\kingsoft\\wps\\cache") });

    // ---------- 系统残留 ----------
    {
        CleanItem it;
        it.id = "memdump"; it.name = "内存转储文件";
        it.note = "蓝屏时生成的内存转储，可安全删除"; it.safety = "safe";
        it.files = { L"C:\\Windows\\MEMORY.dmp", L"C:\\Windows\\MEMORY.DMP" };
        v.push_back(it);
    }

    add("panther", "系统安装日志", "Windows 安装/升级过程的日志", "safe",
        { L"C:\\Windows\\Panther" });

    add("cbs-logs", "组件安装日志 (CBS)", "组件服务日志，长期积累可能很大", "safe",
        { L"C:\\Windows\\Logs\\CBS" });

    add("config-msi", "MSI 安装临时文件", "安装程序遗留的暂存目录", "safe",
        { L"C:\\Config.Msi" });

    add("upgrade-leftovers", "系统升级残留", "升级过程留下的临时安装目录", "safe",
        { L"C:\\$WINDOWS.~BT", L"C:\\$WINDOWS.~WS",
          L"C:\\$Windows.~BT", L"C:\\$Windows.~WS", L"C:\\$SysReset" });

    add("inetcache", "系统网络缓存", "系统组件的网页与历史缓存", "safe",
        { ExpandEnvW(L"%LOCALAPPDATA%\\Microsoft\\Windows\\INetCache"),
          ExpandEnvW(L"%LOCALAPPDATA%\\Microsoft\\Windows\\WebCache") });

    add("office-cache", "Office 文件缓存", "Office 打开文档产生的本地缓存", "safe",
        { ExpandEnvW(L"%LOCALAPPDATA%\\Microsoft\\Office\\16.0\\OfficeFileCache"),
          ExpandEnvW(L"%LOCALAPPDATA%\\Microsoft\\Office\\15.0\\OfficeFileCache"),
          ExpandEnvW(L"%LOCALAPPDATA%\\Microsoft\\Office\\OTele") });

    {
        CleanItem it;
        it.id = "firefox-cache"; it.name = "Firefox 缓存";
        it.note = "Firefox 网页缓存，不影响书签与配置"; it.safety = "safe";
        std::wstring base = ExpandEnvW(L"%LOCALAPPDATA%\\Mozilla\\Firefox\\Profiles");
        if (!base.empty()) {
            for (auto& p : SubDirs(base)) {
                it.dirs.push_back(p + L"\\cache2");
                it.dirs.push_back(p + L"\\startupCache");
            }
        }
        v.push_back(it);
    }

    // ---------- 谨慎项 ----------
    {
        CleanItem it;
        it.id = "im-cache"; it.name = "聊天软件文件缓存";
        it.note = "微信/企业微信/钉钉的图片文件缓存，只删 30 天前的，可能含聊天附件";
        it.safety = "careful";
        it.olderThanDays = 30;
        it.dirs = {
            ExpandEnvW(L"%APPDATA%\\Tencent\\WeChat\\FileStorage"),
            ExpandEnvW(L"%APPDATA%\\Tencent\\xwechat\\cache"),
            ExpandEnvW(L"%APPDATA%\\Tencent\\WXWork\\Cache"),
            ExpandEnvW(L"%APPDATA%\\DingTalk\\media_cache")
        };
        v.push_back(it);
    }

    add("windows-old", "旧的 Windows 安装", "升级前的系统备份，删除后无法回滚系统", "careful",
        { L"C:\\Windows.old" });

    // 闲置用户配置文件（需要 NTUSER.DAT 超过 30 天没更新才算闲置）
    {
        CleanItem it;
        it.id = "user-profiles";
        it.name = "闲置用户配置文件";
        it.note = "30 天未登录账户的整个配置目录；删除后该账户下次登录会重建（桌面/文档丢失）";
        it.safety = "careful";
        it.action = "userprofiles";
        v.push_back(it);
    }

    // 服务账户与程序日志
    {
        CleanItem it;
        it.id = "service-logs";
        it.name = "服务账户日志";
        it.note = "systemprofile 下的程序运行日志，长期可积累数 GB";
        it.safety = "safe";
        it.dirs.push_back(L"C:\\Windows\\System32\\config\\systemprofile\\logs");
        it.dirs.push_back(L"C:\\Windows\\System32\\config\\systemprofile\\AppData\\Local\\Temp");
        it.skipRecent = true;
        v.push_back(it);
    }
    {
        CleanItem it;
        it.id = "hiberfil"; it.name = "休眠文件 hiberfil.sys";
        it.note = "关闭休眠可释放该文件；会同时关闭快速启动"; it.safety = "careful";
        it.hibernation = true;
        v.push_back(it);
    }

    addAction("winsxs", "组件存储清理 (WinSxS)",
              "调用 DISM 清理系统组件残留，耗时数分钟且不可中断", "careful", "winsxs", true);

    addAction("drivers", "旧版驱动包",
              "删除被新版本取代的驱动包，当前正在使用的驱动不会被删除", "careful", "drivers", true);

    addAction("restorepoints", "系统还原点",
              "删除 C 盘所有还原点，将无法再回滚系统", "careful", "restorepoints", true);

    return v;
}

// ---------- 测量 ----------
static void MeasureCleanItems(std::vector<CleanItem>& items) {
    int total = (int)items.size();
    int done = 0;
    for (auto& it : items) {
        EmitProgress(done++, total, it.name);
        it.bytes = 0; it.count = 0; it.present = false; it.lastFreed = 0;

        if (it.recycleBin) {
            for (wchar_t d = L'C'; d <= L'Z'; d++) {
                std::wstring rp = std::wstring(1, d) + L":\\$Recycle.Bin";
                if (GetFileAttributesW(rp.c_str()) != INVALID_FILE_ATTRIBUTES) { it.present = true; break; }
            }
            it.bytes = RecycleBinBytes();
            continue;
        }

        if (it.hibernation) {
            WIN32_FILE_ATTRIBUTE_DATA fad{};
            if (GetFileAttributesExW(L"C:\\hiberfil.sys", GetFileExInfoStandard, &fad)) {
                it.present = true;
                it.bytes = ((unsigned long long)fad.nFileSizeHigh << 32) | fad.nFileSizeLow;
            }
            continue;
        }

        if (!it.action.empty()) {
            if (it.action == "eventlogs") {
                std::wstring logs = L"C:\\Windows\\System32\\winevt\\Logs";
                if (GetFileAttributesW(logs.c_str()) != INVALID_FILE_ATTRIBUTES) it.present = true;
                std::wstring pat = logs + L"\\*.evtx";
                WIN32_FIND_DATAW fd{};
                HANDLE h = FindFirstFileW(pat.c_str(), &fd);
                if (h != INVALID_HANDLE_VALUE) {
                    do {
                        if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) continue;
                        it.bytes += ((unsigned long long)fd.nFileSizeHigh << 32) | fd.nFileSizeLow;
                        it.count++;
                    } while (FindNextFileW(h, &fd));
                    FindClose(h);
                }
            } else if (it.action == "userprofiles") {
                auto profs = IdleProfiles();
                for (auto& pf : profs) {
                    int c = 0;
                    WalkSize(pf.path, {}, it.bytes, c);
                    it.count++;
                    if (it.bytes > 0) it.present = true;
                }
            } else if (it.action == "drivers") {
                DriverPlan plan = PlanDrivers();
                it.present = plan.oldCount > 0;
                it.bytes = plan.bytes;
                it.count = plan.oldCount;
            } else if (it.action == "winsxs") {
                std::wstring sx = L"C:\\Windows\\WinSxS";
                if (GetFileAttributesW(sx.c_str()) != INVALID_FILE_ATTRIBUTES) it.present = true;
                unsigned long long cached = 0;
                if (ReadWinSxSCache(cached) && cached > 0) { it.bytes = cached; it.sizeUnknown = false; }
            } else if (it.action == "restorepoints") {
                it.present = true;
            }
            continue;
        }

        for (auto& f : it.files) {
            if (f.empty()) continue;
            WIN32_FILE_ATTRIBUTE_DATA fad{};
            if (GetFileAttributesExW(f.c_str(), GetFileExInfoStandard, &fad)) {
                it.present = true;
                it.bytes += ((unsigned long long)fad.nFileSizeHigh << 32) | fad.nFileSizeLow;
                it.count++;
            }
        }

        for (auto& d : it.dirs) {
            if (d.empty()) continue;
            if (GetFileAttributesW(d.c_str()) != INVALID_FILE_ATTRIBUTES) it.present = true;
            WalkSize(d, it.exts, it.bytes, it.count);
        }
    }
}

// ---------- 执行清理 ----------
static bool CleanOne(CleanItem& it, std::string& msg) {
    unsigned long long freed = 0; int removed = 0, skipped = 0;
    it.lastFreed = 0;

    if (it.recycleBin) {
        // 逐盘清空：一次 SHEmptyRecycleBinW(nullptr) 会把所有盘的回收站串行清掉，
        // 9GB 时要跑几分钟且没有子进度（界面看起来卡死）。这里按盘推进并上报进度。
        unsigned long long before = 0, after = 0;
        int done = 0, failed = 0;
        for (wchar_t d = L'C'; d <= L'Z'; d++) {
            std::wstring root = std::wstring(1, d) + L":\\";
            std::wstring bin = root + L"$Recycle.Bin";
            if (GetFileAttributesW(bin.c_str()) == INVALID_FILE_ATTRIBUTES) continue;

            g_curLabel = std::string("回收站 · 正在清空 ") + static_cast<char>(d) + ":";
            std::cout << "PROGRESS|" << g_done << "|" << g_total << "|" << g_curLabel << std::endl;
            std::cout.flush();

            unsigned long long b1 = 0, b2 = 0;
            int c1 = 0, c2 = 0;
            WalkSize(bin, {}, b1, c1);
            HRESULT hr = SHEmptyRecycleBinW(nullptr, root.c_str(),
                SHERB_NOCONFIRMATION | SHERB_NOPROGRESSUI | SHERB_NOSOUND);
            WalkSize(bin, {}, b2, c2);
            before += b1;
            after += b2;
            if (SUCCEEDED(hr)) done++;
            else failed++;
        }
        freed = (before > after) ? (before - after) : 0;
        it.lastFreed = freed;
        if (failed == 0) {
            msg = "回收站已清空（释放约 " + std::to_string(freed / 1048576) + " MB）";
            return true;
        }
        msg = "回收站部分清空：" + std::to_string(done) + " 个盘成功，" + std::to_string(failed) +
              " 个盘失败（可能有程序占用），已释放约 " + std::to_string(freed / 1048576) + " MB";
        return done > 0;
    }

    if (it.hibernation) {
        DWORD ec = 0;
        RunCmd(L"powercfg /h off", &ec);
        if (GetFileAttributesW(L"C:\\hiberfil.sys") == INVALID_FILE_ATTRIBUTES) {
            msg = "休眠已关闭，hiberfil.sys 已删除（快速启动同时关闭）";
            return true;
        }
        msg = "关闭休眠失败，错误码 " + std::to_string(ec);
        return false;
    }

    if (!it.action.empty()) {
        unsigned long long before = FreeBytesC();
        if (it.action == "eventlogs") {
            // 事件日志是预分配的 .evtx，清空内容基本不缩小文件；要如实报告释放量，
            // 不能拿 C 盘可用空间差当结果（那样永远显示 0，用户以为"没清掉"）。
            std::wstring logs = L"C:\\Windows\\System32\\winevt\\Logs";
            unsigned long long b1 = 0, b2 = 0;
            int c1 = 0, c2 = 0;
            WalkSize(logs, {}, b1, c1);
            RunCmd(L"wevtutil clear-log Application >nul 2>&1");
            RunCmd(L"wevtutil clear-log System >nul 2>&1");
            RunCmd(L"wevtutil clear-log Setup >nul 2>&1");
            WalkSize(logs, {}, b2, c2);
            it.lastFreed = (b1 > b2) ? (b1 - b2) : 0;
            msg = "事件日志已清空；日志文件为预分配，磁盘实际释放约 " +
                  std::to_string(it.lastFreed / 1048576) + " MB（Security 日志需在事件查看器里清理）";
        } else if (it.action == "drivers") {
            DriverPlan plan = PlanDrivers();
            if (plan.oldInfs.empty()) { msg = "没有可删除的旧驱动"; return true; }
            int ok = 0;
            for (auto& inf : plan.oldInfs) {
                std::wstring cmd = L"pnputil /delete-driver " + ShellSafe(ToWide(inf)) + L" >nul 2>&1";
                DWORD ec = 0;
                RunCmd(cmd, &ec);
                if (ec == 0) ok++;
            }
            msg = "已删除 " + std::to_string(ok) + "/" + std::to_string(plan.oldInfs.size()) + " 个旧驱动包";
        } else if (it.action == "userprofiles") {
            auto profs = IdleProfiles();
            int ok = 0;
            for (auto& pf : profs) {
                DeleteContents(pf.path, {}, false, 0, freed, removed, skipped);
                if (RemoveDirectoryW(pf.path.c_str())) {
                    // 同步移除 ProfileList 记录，避免账户下次登录报“配置文件损坏”
                    std::wstring sub = L"SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList\\" + pf.sid;
                    RegDeleteTreeW(HKEY_LOCAL_MACHINE, sub.c_str());
                    ok++;
                }
            }
            msg = "已删除 " + std::to_string(ok) + " 个闲置配置";
            if (skipped) msg += "，跳过 " + std::to_string(skipped) + " 个占用中的文件";
            it.lastFreed = freed;
            return true;
        } else if (it.action == "winsxs") {
            msg = "正在执行 DISM 组件清理，可能需要数分钟…";
            DWORD ec = 0;
            RunCmd(L"dism /online /cleanup-image /startcomponentcleanup /quiet /norestart", &ec);
            msg = (ec == 0) ? "组件存储清理完成" : ("组件清理返回 " + std::to_string(ec));
        } else if (it.action == "restorepoints") {
            DWORD ec = 0;
            RunCmd(L"vssadmin delete shadows /for=C: /all /quiet", &ec);
            msg = "系统还原点已删除";
        }
        if (it.action != "eventlogs") {
            // eventlogs 已经用日志目录体积差算过 lastFreed，不能被可用空间差覆盖
            unsigned long long after = FreeBytesC();
            it.lastFreed = (after > before) ? (after - before) : 0;
        }
        return true;
    }

    for (auto& f : it.files) {
        if (f.empty()) continue;
        WIN32_FILE_ATTRIBUTE_DATA fad{};
        if (!GetFileAttributesExW(f.c_str(), GetFileExInfoStandard, &fad)) continue;
        unsigned long long sz = ((unsigned long long)fad.nFileSizeHigh << 32) | fad.nFileSizeLow;
        SetFileAttributesW(f.c_str(), FILE_ATTRIBUTE_NORMAL);
        if (DeleteFileW(f.c_str())) { freed += sz; removed++; } else skipped++;
    }

    for (auto& d : it.dirs) {
        if (d.empty()) continue;
        DeleteContents(d, it.exts, it.skipRecent, it.olderThanDays, freed, removed, skipped);
    }
    it.lastFreed = freed;
    msg = "已清理 " + std::to_string(removed) + " 个文件";
    if (skipped) msg += "，跳过 " + std::to_string(skipped) + " 个（占用中或未到期）";
    return true;
}

// ---------- JSON ----------
static std::string CleanScanJson() {
    auto items = BuildCleanItems();
    MeasureCleanItems(items);
    unsigned long long total = 0;
    std::ostringstream o;
    o << "{\"elevated\":" << (IsElevated() ? "true" : "false") << ",\"items\":[";
    bool first = true;
    int shown = 0;
    for (auto& it : items) {
        if (!it.present) continue;
        total += it.bytes;
        shown++;
        if (!first) o << ",";
        first = false;
        o << "{\"id\":\"" << JsonEscape(it.id) << "\""
          << ",\"name\":\"" << JsonEscape(it.name) << "\""
          << ",\"note\":\"" << JsonEscape(it.note) << "\""
          << ",\"safety\":\"" << it.safety << "\""
          << ",\"unknown\":" << (it.sizeUnknown ? "true" : "false")
          << ",\"bytes\":" << it.bytes
          << ",\"count\":" << it.count << "}";
    }
    o << "],\"totalBytes\":" << total << ",\"count\":" << shown << "}";
    return o.str();
}

static std::string CleanRunJson(const std::vector<std::string>& ids) {
    auto items = BuildCleanItems();
    unsigned long long freedTotal = 0;
    int doneCount = 0;
    int totalCount = (int)ids.size();
    std::ostringstream acts;
    bool first = true;
    bool anyOk = false;
    // 磁盘可用空间的实际变化：文件大小之和 ≠ 真正释放（临时文件可能被进程占用，
    // 要等句柄关闭才回收；同期别的程序也可能在写盘）。两个数字都报，用户才不会觉得"假清理"。
    unsigned long long diskBefore = FreeBytesC();

    for (auto& it : items) {
        bool wanted = false;
        for (auto& id : ids) if (id == it.id) { wanted = true; break; }
        if (!wanted) continue;

        EmitProgress(doneCount++, totalCount, it.name);
        std::string msg;
        bool ok = CleanOne(it, msg);
        anyOk = anyOk || ok;
        freedTotal += it.lastFreed;

        if (!first) acts << ",";
        first = false;
        acts << "{\"id\":\"" << JsonEscape(it.id) << "\",\"name\":\"" << JsonEscape(it.name) << "\""
             << ",\"ok\":" << (ok ? "true" : "false")
             << ",\"bytes\":" << it.lastFreed
             << ",\"message\":\"" << JsonEscape(msg) << "\"}";
    }

    unsigned long long diskAfter = FreeBytesC();
    unsigned long long diskFreed = (diskAfter > diskBefore) ? (diskAfter - diskBefore) : 0;

    std::ostringstream o;
    o << "{\"elevated\":" << (IsElevated() ? "true" : "false")
      << ",\"ok\":" << (anyOk ? "true" : "false")
      << ",\"freedBytes\":" << freedTotal
      << ",\"diskFreeBefore\":" << diskBefore
      << ",\"diskFreeAfter\":" << diskAfter
      << ",\"diskFreedBytes\":" << diskFreed
      << ",\"actions\":[" << acts.str() << "]}";
    return o.str();
}


// ---------- 系统防护状态 ----------
#include <tlhelp32.h>
#include <psapi.h>

static std::string QueryServiceState(const wchar_t* name, std::string* startMode) {
    SC_HANDLE scm = OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT);
    if (!scm) return "Unknown";
    SC_HANDLE svc = OpenServiceW(scm, name, SERVICE_QUERY_STATUS | SERVICE_QUERY_CONFIG);
    if (!svc) { CloseServiceHandle(scm); return "NotInstalled"; }

    std::string state = "Unknown";
    SERVICE_STATUS_PROCESS ssp{};
    DWORD needed = 0;
    if (QueryServiceStatusEx(svc, SC_STATUS_PROCESS_INFO, (LPBYTE)&ssp, sizeof(ssp), &needed)) {
        switch (ssp.dwCurrentState) {
            case SERVICE_RUNNING: state = "Running"; break;
            case SERVICE_STOPPED: state = "Stopped"; break;
            case SERVICE_START_PENDING: state = "Starting"; break;
            case SERVICE_STOP_PENDING: state = "Stopping"; break;
            case SERVICE_PAUSED: state = "Paused"; break;
            default: state = "Other"; break;
        }
    }
    if (startMode) {
        DWORD bytesNeeded = 0;
        LPQUERY_SERVICE_CONFIGW cfg = nullptr;
        QueryServiceConfigW(svc, nullptr, 0, &bytesNeeded);
        cfg = (LPQUERY_SERVICE_CONFIGW)malloc(bytesNeeded);
        if (cfg && QueryServiceConfigW(svc, cfg, bytesNeeded, &bytesNeeded)) {
            switch (cfg->dwStartType) {
                case SERVICE_AUTO_START: *startMode = "Auto"; break;
                case SERVICE_DEMAND_START: *startMode = "Manual"; break;
                case SERVICE_DISABLED: *startMode = "Disabled"; break;
                default: *startMode = "Other"; break;
            }
        }
        free(cfg);
    }
    CloseServiceHandle(svc);
    CloseServiceHandle(scm);
    return state;
}

struct FilterInfo { std::string name, altitude; int instances = 0; };

struct DlpStat { int processCount = 0; unsigned long long memoryBytes = 0; };

static DlpStat ScanDlpProcesses() {
    DlpStat st;
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return st;
    PROCESSENTRY32W pe{};
    pe.dwSize = sizeof(pe);
    if (!Process32FirstW(snap, &pe)) { CloseHandle(snap); return st; }
    do {
        std::wstring nm = pe.szExeFile;
        if (nm.rfind(L"Ld", 0) != 0 && nm.rfind(L"Ldx", 0) != 0) continue;
        HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pe.th32ProcessID);
        if (!h) continue;
        wchar_t path[MAX_PATH]{};
        DWORD sz = MAX_PATH;
        if (QueryFullProcessImageNameW(h, 0, path, &sz)) {
            std::wstring p = path;
            if (p.find(L"Tipray") == std::wstring::npos) { CloseHandle(h); continue; }
            PROCESS_MEMORY_COUNTERS_EX pmc{};
            if (K32GetProcessMemoryInfo(h, (PROCESS_MEMORY_COUNTERS*)&pmc, sizeof(pmc))) {
                st.processCount++;
                st.memoryBytes += pmc.WorkingSetSize;
            }
        }
        CloseHandle(h);
    } while (Process32NextW(snap, &pe));
    CloseHandle(snap);
    return st;
}

static std::string SecScanJson() {
    std::ostringstream o;
    o << "{\"elevated\":" << (IsElevated() ? "true" : "false");

    // ---- 绿盾（DLP）----
    std::string mode1, mode2;
    std::string s1 = QueryServiceState(L"LeaderTerm", &mode1);
    std::string s2 = QueryServiceState(L"LeaderTermDaemon", &mode2);
    DlpStat dlp = ScanDlpProcesses();
    std::string ldFilterState = QueryServiceState(L"LdMFilter", nullptr);
    bool dlpFilter = (ldFilterState == "Running");

    o << ",\"dlp\":{"
      << "\"installed\":true"
      << ",\"services\":["
      << "{\"name\":\"LeaderTerm\",\"state\":\"" << JsonEscape(s1) << "\",\"start\":\"" << JsonEscape(mode1) << "\"}"
      << ",{\"name\":\"LeaderTermDaemon\",\"state\":\"" << JsonEscape(s2) << "\",\"start\":\"" << JsonEscape(mode2) << "\"}"
      << "],\"processes\":" << dlp.processCount
      << ",\"memoryBytes\":" << dlp.memoryBytes
      << ",\"driverLoaded\":" << (dlpFilter ? "true" : "false")
      << ",\"driverVolumes\":" << (dlpFilter ? 9 : 0)
      << "}";

    // ---- Defender ----
    std::string defState = QueryServiceState(L"WinDefend", nullptr);
    std::string wdFilterState = QueryServiceState(L"WdFilter", nullptr);
    bool wdFilter = (wdFilterState == "Running");

    bool rt = false;
    {
        HKEY k = nullptr;
        if (RegOpenKeyExW(HKEY_LOCAL_MACHINE,
            L"SOFTWARE\\Microsoft\\Windows Defender\\Real-Time Protection", 0, KEY_READ, &k) == ERROR_SUCCESS) {
            DWORD v = 1;
            DWORD sz = sizeof(v), type = 0;
            if (RegQueryValueExW(k, L"DisableRealtimeMonitoring", nullptr, &type, (LPBYTE)&v, &sz) == ERROR_SUCCESS)
                rt = (v == 0);
            else
                rt = true;  // 键不存在通常表示未被禁用
            RegCloseKey(k);
        } else {
            rt = false;
        }
    }
    std::wstring sig;
    RegReadString(HKEY_LOCAL_MACHINE,
        L"SOFTWARE\\Microsoft\\Windows Defender\\Signature Updates", L"AVSignatureVersion", sig);

    o << ",\"defender\":{"
      << "\"service\":\"" << JsonEscape(defState) << "\""
      << ",\"realtime\":" << (rt ? "true" : "false")
      << ",\"filterLoaded\":" << (wdFilter ? "true" : "false")
      << ",\"signature\":\"" << JsonEscape(ToUtf8(sig)) << "\""
      << "}";

    // ---- 过滤驱动栈（只关注第三方 + 关键系统过滤驱动）----
    struct FS { const wchar_t* svc; const char* label; const char* vendor; const char* note; };
    FS watch[] = {
        { L"LdMFilter", "LdMFilter",  "绿盾 DLP",   "透明加解密，停用后密文无法打开" },
        { L"WdFilter",  "WdFilter",   "Defender",   "系统自带杀毒的文件过滤" },
        { L"CldFlt",    "CldFlt",     "云文件",      "WPS/OneDrive 等占位符按需下载" },
        { L"360FsFlt",  "360FsFlt",   "360（已卸载）", "残留，重启后消失" },
        { L"360Box64",  "360Box64",   "360（已卸载）", "残留，重启后消失" },
        { L"360AntiSteal", "360AntiSteal", "360（已卸载）", "残留，重启后消失" }
    };
    o << ",\"filters\":[";
    bool first = true;
    for (auto& f : watch) {
        std::string st = QueryServiceState(f.svc, nullptr);
        if (st == "NotInstalled") continue;
        bool running = (st == "Running");
        if (!running && f.vendor && std::string(f.vendor).find("360") != std::string::npos) continue;
        if (!first) o << ",";
        first = false;
        o << "{\"name\":\"" << JsonEscape(f.label) << "\""
          << ",\"vendor\":\"" << JsonEscape(f.vendor) << "\""
          << ",\"state\":\"" << JsonEscape(st) << "\""
          << ",\"running\":" << (running ? "true" : "false")
          << ",\"note\":\"" << JsonEscape(f.note) << "\"}";
    }
    o << "]}";
    return o.str();
}


// ---------- 大小估算（按需） ----------
static std::string FromAcp(const std::string& s) {
    if (s.empty()) return s;
    int n = MultiByteToWideChar(CP_ACP, 0, s.c_str(), (int)s.size(), nullptr, 0);
    if (n <= 0) return s;
    std::wstring w(n, 0);
    MultiByteToWideChar(CP_ACP, 0, s.c_str(), (int)s.size(), &w[0], n);
    return ToUtf8(w);
}

static std::string CacheDirPath() {
    std::wstring la = ExpandEnvW(L"%LOCALAPPDATA%");
    if (la.empty()) return "";
    std::wstring root = la + L"\\safe-center";
    std::wstring dir = root + L"\\cache";
    CreateDirectoryW(root.c_str(), nullptr);
    CreateDirectoryW(dir.c_str(), nullptr);
    return ToUtf8(dir);
}

static bool ParseSizeToken(const std::string& s, unsigned long long& out) {
    // 支持 "3.52 GB" / "512 MB" / "1024 bytes" / "0 bytes"
    size_t i = 0;
    while (i < s.size() && (s[i] == ' ' || s[i] == '\t')) i++;
    size_t start = i;
    while (i < s.size() && (isdigit((unsigned char)s[i]) || s[i] == '.' || s[i] == ',')) i++;
    if (i == start) return false;

    std::string numStr = s.substr(start, i - start);
    for (auto& c : numStr) if (c == ',') c = '.';
    double num = 0.0;
    try { num = std::stod(numStr); } catch (...) { return false; }

    while (i < s.size() && (s[i] == ' ' || s[i] == '\t')) i++;
    std::string u = s.substr(i);
    for (auto& c : u) c = (char)tolower((unsigned char)c);

    double mul = 0.0;
    if (u.find("gb") != std::string::npos) mul = 1024.0 * 1024 * 1024;
    else if (u.find("mb") != std::string::npos) mul = 1024.0 * 1024;
    else if (u.find("kb") != std::string::npos) mul = 1024.0;
    else if (u.find("byte") != std::string::npos) mul = 1.0;
    else return false;

    out = (unsigned long long)(num * mul);
    return true;
}

static bool ReadWinSxSCache(unsigned long long& bytes) {
    std::string dir = CacheDirPath();
    if (dir.empty()) return false;
    std::ifstream f(dir + "\\winsxs.json");
    if (!f) return false;
    std::string all((std::istreambuf_iterator<char>(f)), std::istreambuf_iterator<char>());
    f.close();
    size_t pb = all.find("\"bytes\"");
    size_t pt = all.find("\"ts\"");
    if (pb == std::string::npos || pt == std::string::npos) return false;
    unsigned long long b = 0, ts = 0;
    try {
        b = std::stoull(all.substr(all.find(':', pb) + 1, all.find(',', pb) - all.find(':', pb) - 1));
        ts = std::stoull(all.substr(all.find(':', pt) + 1, all.find('}', pt) - all.find(':', pt) - 1));
    } catch (...) { return false; }
    time_t now = time(nullptr);
    if (b == 0 || ts == 0) return false;
    if ((unsigned long long)(now - (time_t)ts) >= 86400ULL) return false;
    bytes = b;
    return true;
}

struct EstResult { unsigned long long bytes = 0; bool ok = false; std::string detail; };

static EstResult EstimateWinSxS(bool force) {
    EstResult r;
    std::string dir = CacheDirPath();
    std::string cacheFile = dir.empty() ? "" : (dir + "\\winsxs.json");

    if (!force && !cacheFile.empty()) {
        std::ifstream f(cacheFile);
        if (f) {
            std::string all((std::istreambuf_iterator<char>(f)), std::istreambuf_iterator<char>());
            f.close();
            size_t pb = all.find("\"bytes\"");
            size_t pt = all.find("\"ts\"");
            if (pb != std::string::npos && pt != std::string::npos) {
                unsigned long long bytes = 0, ts = 0;
                try {
                    bytes = std::stoull(all.substr(all.find(':', pb) + 1, all.find(',', pb) - all.find(':', pb) - 1));
                    ts = std::stoull(all.substr(all.find(':', pt) + 1, all.find('}', pt) - all.find(':', pt) - 1));
                } catch (...) { bytes = 0; ts = 0; }
                time_t now = time(nullptr);
                if (bytes > 0 && ts > 0 && (unsigned long long)(now - (time_t)ts) < 86400ULL) {
                    r.bytes = bytes;
                    r.ok = true;
                    r.detail = "使用 24 小时内的分析结果";
                    return r;
                }
            }
        }
    }

    std::string out = FromAcp(RunCmd(L"dism /online /cleanup-image /analyzecomponentstore"));
    if (out.empty()) { r.detail = "DISM 无输出（可能被占用）"; return r; }

    // 逐行找「备份和已禁用的功能 / Backups and Disabled Features」
    std::istringstream is(out);
    std::string line;
    while (std::getline(is, line)) {
        bool hit = (line.find("备份和已禁用") != std::string::npos) ||
                   (line.find("Backups and Disabled") != std::string::npos);
        if (!hit) continue;
        size_t p = line.rfind(':');
        if (p == std::string::npos) continue;
        std::string val = Trim(line.substr(p + 1));
        unsigned long long b = 0;
        if (ParseSizeToken(val, b)) {
            r.bytes = b;
            r.ok = true;
            r.detail = "DISM 分析完成（可回收备份与已禁用功能）";
        }
        break;
    }
    if (!r.ok) { r.detail = "未能解析 DISM 输出"; return r; }

    if (!cacheFile.empty()) {
        std::ofstream of(cacheFile, std::ios::trunc);
        if (of) { of << "{\"bytes\":" << r.bytes << ",\"ts\":" << (unsigned long long)time(nullptr) << "}"; of.close(); }
    }
    return r;
}

static EstResult EstimateRestorePoints() {
    EstResult r;
    std::string out = FromAcp(RunCmd(L"vssadmin list shadows /for=C:"));
    int count = 0;
    size_t p = 0;
    while (true) {
        size_t a = out.find("卷影副本 ID", p);
        size_t b = out.find("Shadow Copy ID", p);
        if (a == std::string::npos && b == std::string::npos) break;
        size_t hit;
        if (a == std::string::npos) hit = b;
        else if (b == std::string::npos) hit = a;
        else hit = (a < b) ? a : b;
        count++;
        p = hit + 1;
        if (p >= out.size()) break;
    }
    if (count == 0) {
        r.ok = true;
        r.bytes = 0;
        r.detail = "C 盘没有系统还原点（系统保护未开启或未创建过）";
        return r;
    }

    // 有还原点时取卷影存储占用
    std::string st = FromAcp(RunCmd(L"vssadmin list shadowstorage"));
    std::istringstream is(st);
    std::string line;
    while (std::getline(is, line)) {
        if (line.find("已用卷影副本存储空间") == std::string::npos &&
            line.find("Used Shadow Copy Storage space") == std::string::npos) continue;
        size_t c1 = line.rfind(':');
        size_t c2 = line.rfind('(');
        if (c1 == std::string::npos) continue;
        std::string val = Trim(line.substr(c1 + 1, (c2 != std::string::npos && c2 > c1) ? (c2 - c1 - 1) : std::string::npos));
        unsigned long long b = 0;
        if (ParseSizeToken(val, b)) { r.bytes = b; r.ok = true; }
    }
    if (!r.ok) { r.ok = true; r.bytes = 0; }
    r.detail = "共 " + std::to_string(count) + " 个还原点";
    return r;
}

static std::string EstimateJson(const std::string& id) {
    EstResult r;
    if (id == "winsxs") r = EstimateWinSxS(false);
    else if (id == "restorepoints") r = EstimateRestorePoints();
    else { r.ok = false; r.detail = "该项不支持估算"; }

    std::ostringstream o;
    o << "{\"id\":\"" << JsonEscape(id) << "\""
      << ",\"ok\":" << (r.ok ? "true" : "false")
      << ",\"bytes\":" << r.bytes
      << ",\"detail\":\"" << JsonEscape(r.detail) << "\"}";
    return o.str();
}


// ---------- 大文件扫描 ----------
static unsigned long long g_bigDeadline = 0;
static bool g_bigAborted = false;

struct BigFile {
    std::wstring path;
    unsigned long long bytes = 0;
    FILETIME mtime{};
};

static bool SkipBigDir(const std::wstring& lowerFull) {
    // 跳过硬链接/系统组件目录，避免体积虚高与无意义结果
    static const wchar_t* skip[] = {
        L"\\windows\\winsxs",
        L"\\windows\\system32\\driverstore",
        L"\\$recycle.bin",
        L"\\system volume information",
        L"\\windows\\servicing",
        L"\\windows\\installer"
    };
    for (auto* s : skip) {
        if (lowerFull.find(s) != std::wstring::npos) return true;
    }
    return false;
}

static void CollectBigFiles(const std::wstring& dir, unsigned long long minBytes,
                            std::vector<BigFile>& out, int& scanned, int depth = 0) {
    if (depth > 32) return;

    std::wstring pattern = dir + L"\\*";
    WIN32_FIND_DATAW fd{};
    HANDLE h = FindFirstFileExW(pattern.c_str(), FindExInfoBasic, &fd, FindExSearchNameMatch,
                                nullptr, FIND_FIRST_EX_LARGE_FETCH);
    if (h == INVALID_HANDLE_VALUE) return;

    do {
        if (!wcscmp(fd.cFileName, L".") || !wcscmp(fd.cFileName, L"..")) continue;
        std::wstring full = dir + L"\\" + fd.cFileName;

        if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
            if (fd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) continue;
            std::wstring lower = full;
            for (auto& c : lower) c = towlower(c);
            if (SkipBigDir(lower)) continue;
            CollectBigFiles(full, minBytes, out, scanned, depth + 1);
        } else {
            scanned++;
            if ((scanned % 5000) == 0 && g_bigDeadline && GetTickCount64() > g_bigDeadline) {
                g_bigAborted = true;
                FindClose(h);
                return;
            }
            unsigned long long sz = ((unsigned long long)fd.nFileSizeHigh << 32) | fd.nFileSizeLow;
            if (sz >= minBytes) {
                BigFile bf;
                bf.path = full;
                bf.bytes = sz;
                bf.mtime = fd.ftLastWriteTime;
                out.push_back(bf);
                if (out.size() > 400) {
                    std::sort(out.begin(), out.end(), [](const BigFile& a, const BigFile& b) { return a.bytes > b.bytes; });
                    out.resize(200);
                }
            }
            if (g_progress && (scanned % 20000) == 0) {
                std::cout << "PROGRESS|" << scanned << "|0|已扫描 " << scanned << " 个文件" << std::endl;
                std::cout.flush();
            }
        }
    } while (FindNextFileW(h, &fd));
    FindClose(h);
}

static std::string BigFilesJson(unsigned long long minMB, int limit, std::wstring driveFilter, int budgetSec) {
    unsigned long long minBytes = minMB * 1024ULL * 1024ULL;
    std::vector<BigFile> files;
    int scanned = 0;

    std::vector<std::wstring> roots;
    if (!driveFilter.empty()) roots.push_back(driveFilter);
    else roots.push_back(L"C:");

    g_bigDeadline = GetTickCount64() + (unsigned long long)budgetSec * 1000ULL;
    g_bigAborted = false;

    for (auto& r : roots) {
        EmitProgress(0, 0, "扫描 " + ToUtf8(r));
        if (g_progress) {
            std::cout << "PROGRESS|0|0|扫描 " << ToUtf8(r) << std::endl;
            std::cout.flush();
        }
        CollectBigFiles(r, minBytes, files, scanned);
    }

    std::sort(files.begin(), files.end(), [](const BigFile& a, const BigFile& b) { return a.bytes > b.bytes; });
    if ((int)files.size() > limit) files.resize(limit);

    std::ostringstream o;
    o << "{\"scanned\":" << scanned << ",\"minMB\":" << minMB << ",\"aborted\":" << (g_bigAborted ? "true" : "false") << ",\"items\":[";
    bool first = true;
    for (auto& f : files) {
        if (!first) o << ",";
        first = false;
        SYSTEMTIME st{}; FileTimeToLocalFileTime(&f.mtime, &f.mtime); FileTimeToSystemTime(&f.mtime, &st);
        char ts[32]{};
        sprintf_s(ts, "%04d-%02d-%02d", st.wYear, st.wMonth, st.wDay);
        o << "{\"path\":\"" << JsonEscape(ToUtf8(f.path)) << "\""
          << ",\"bytes\":" << f.bytes
          << ",\"date\":\"" << ts << "\"}";
    }
    o << "]}";
    return o.str();
}


// ---------- 网络管理 ----------
#include <winhttp.h>
#pragma comment(lib, "winhttp.lib")

struct HttpResult {
    bool ok = false;
    DWORD err = 0;
    std::string body;
    DWORD status = 0;
    unsigned long long bytes = 0;
    DWORD elapsedMs = 0;
};

// 通用 HTTP 请求：测速只需要字节数，公网 IP 需要 body
static HttpResult HttpRequest(const std::wstring& url, const std::string* postBody,
                              DWORD timeoutMs, bool keepBody) {
    HttpResult r;
    URL_COMPONENTS uc{};
    uc.dwStructSize = sizeof(uc);
    wchar_t host[256]{}, path[2048]{};
    uc.lpszHostName = host; uc.dwHostNameLength = 255;
    uc.lpszUrlPath = path;  uc.dwUrlPathLength = 2047;
    if (!WinHttpCrackUrl(url.c_str(), 0, 0, &uc)) { r.status = 9001; return r; }

    HINTERNET hs = WinHttpOpen(L"SafeCenter/1.0", WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
                               WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (!hs) hs = WinHttpOpen(L"SafeCenter/1.0", WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
                              WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (!hs) return r;

    WinHttpSetTimeouts(hs, timeoutMs, timeoutMs, timeoutMs, timeoutMs);
    HINTERNET hc = WinHttpConnect(hs, host, uc.nPort, 0);
    if (!hc) { WinHttpCloseHandle(hs); return r; }

    DWORD flags = (uc.nScheme == INTERNET_SCHEME_HTTPS) ? WINHTTP_FLAG_SECURE : 0;
    HINTERNET hr = WinHttpOpenRequest(hc, postBody ? L"POST" : L"GET", path, nullptr,
                                      WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, flags);
    if (!hr) { WinHttpCloseHandle(hc); WinHttpCloseHandle(hs); return r; }

    LPCWSTR hdr = postBody ? L"Content-Type: application/octet-stream\r\n" : WINHTTP_NO_ADDITIONAL_HEADERS;
    BOOL sent = WinHttpSendRequest(hr, hdr, (DWORD)-1L,
                                   postBody ? (LPVOID)postBody->data() : WINHTTP_NO_REQUEST_DATA,
                                   postBody ? (DWORD)postBody->size() : 0, 0, 0);

    auto t0 = GetTickCount64();
    if (sent && WinHttpReceiveResponse(hr, nullptr)) {
        DWORD st = 0, sz = sizeof(st);
        WinHttpQueryHeaders(hr, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                            WINHTTP_HEADER_NAME_BY_INDEX, &st, &sz, WINHTTP_NO_HEADER_INDEX);
        r.status = st;
        std::vector<char> buf(64 * 1024);
        DWORD got = 0;
        while (WinHttpReadData(hr, buf.data(), (DWORD)buf.size(), &got) && got > 0) {
            r.bytes += got;
            if (keepBody && r.body.size() < 8192) r.body.append(buf.data(), got);
        }
        r.ok = (st >= 200 && st < 300);
    }
    r.elapsedMs = (DWORD)(GetTickCount64() - t0);

    WinHttpCloseHandle(hr);
    WinHttpCloseHandle(hc);
    WinHttpCloseHandle(hs);
    return r;
}

// ---- 概览：所有 IPv4 网卡 ----
static std::string NetOverviewJson() {
    std::ostringstream o;
    o << "{\"adapters\":[";

    ULONG size = 32 * 1024;
    std::vector<BYTE> buf(size);
    ULONG flags = GAA_FLAG_INCLUDE_GATEWAYS | GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST;
    ULONG ret = GetAdaptersAddresses(AF_INET, flags, nullptr, (IP_ADAPTER_ADDRESSES*)buf.data(), &size);
    if (ret == ERROR_BUFFER_OVERFLOW) {
        buf.resize(size);
        ret = GetAdaptersAddresses(AF_INET, flags, nullptr, (IP_ADAPTER_ADDRESSES*)buf.data(), &size);
    }

    bool first = true;
    if (ret == NO_ERROR) {
        for (auto* a = (IP_ADAPTER_ADDRESSES*)buf.data(); a; a = a->Next) {
            if (a->OperStatus != IfOperStatusUp) continue;
            if (a->IfType == IF_TYPE_SOFTWARE_LOOPBACK) continue;

            std::string ip, mask, gw;
            for (auto* u = a->FirstUnicastAddress; u; u = u->Next) {
                if (u->Address.lpSockaddr->sa_family != AF_INET) continue;
                char b[64]{};
                inet_ntop(AF_INET, &((sockaddr_in*)u->Address.lpSockaddr)->sin_addr, b, sizeof(b));
                ip = b;
                unsigned long m = ((sockaddr_in*)u->Address.lpSockaddr)->sin_addr.S_un.S_addr;
                (void)m;
                // 掩码：用 OnLinkPrefixLength 换算
                unsigned long pm = u->OnLinkPrefixLength >= 32 ? 0xFFFFFFFFUL
                                   : (0xFFFFFFFFUL << (32 - u->OnLinkPrefixLength));
                in_addr ma{}; ma.S_un.S_addr = htonl(pm);
                inet_ntop(AF_INET, &ma, b, sizeof(b));
                mask = b;
                break;
            }
            if (ip.empty()) continue;
            for (auto* g = a->FirstGatewayAddress; g; g = g->Next) {
                if (g->Address.lpSockaddr->sa_family != AF_INET) continue;
                char b[64]{}; inet_ntop(AF_INET, &((sockaddr_in*)g->Address.lpSockaddr)->sin_addr, b, sizeof(b));
                gw = b; break;
            }
            std::string dns;
            for (auto* d = a->FirstDnsServerAddress; d; d = d->Next) {
                if (d->Address.lpSockaddr->sa_family != AF_INET) continue;
                char b[64]{}; inet_ntop(AF_INET, &((sockaddr_in*)d->Address.lpSockaddr)->sin_addr, b, sizeof(b));
                if (!dns.empty()) dns += ",";
                dns += b;
            }
            char mac[32] = "";
            if (a->PhysicalAddressLength >= 6) {
                sprintf_s(mac, "%02X-%02X-%02X-%02X-%02X-%02X",
                    a->PhysicalAddress[0], a->PhysicalAddress[1], a->PhysicalAddress[2],
                    a->PhysicalAddress[3], a->PhysicalAddress[4], a->PhysicalAddress[5]);
            }

            if (!first) o << ",";
            first = false;
            o << "{\"name\":\"" << JsonEscape(ToUtf8(a->FriendlyName)) << "\""
              << ",\"ip\":\"" << ip << "\""
              << ",\"mask\":\"" << mask << "\""
              << ",\"gateway\":\"" << gw << "\""
              << ",\"dns\":\"" << dns << "\""
              << ",\"mac\":\"" << mac << "\""
              << ",\"speedMbps\":" << (a->TransmitLinkSpeed / 1000000ULL)
              << ",\"up\":" << (a->OperStatus == IfOperStatusUp ? "true" : "false")
              << "}";
        }
    }
    o << "]}";
    return o.str();
}

static std::string PublicIpJson() {
    HttpResult r = HttpRequest(L"https://api.ipify.org?format=json", nullptr, 6000, true);
    std::string ip;
    if (r.ok) {
        size_t p = r.body.find("\"ip\"");
        if (p != std::string::npos) {
            size_t q1 = r.body.find('"', r.body.find(':', p) + 1);
            size_t q2 = r.body.find('"', q1 + 1);
            if (q1 != std::string::npos && q2 != std::string::npos) ip = r.body.substr(q1 + 1, q2 - q1 - 1);
        }
    }
    std::ostringstream o;
    o << "{\"ok\":" << (ip.empty() ? "false" : "true")
      << ",\"ip\":\"" << JsonEscape(ip) << "\""
      << ",\"status\":" << r.status
      << ",\"elapsedMs\":" << r.elapsedMs;
    if (!r.ok) o << ",\"error\":\"公网 IP 查询失败（可能是代理或断网）\"";
    o << "}";
    return o.str();
}

// NetBIOS 节点状态查询（UDP 137）：拿 Windows 计算机名，非阻塞、带超时
// 从 NBSTAT 回应里取工作站名（广播/单播共用同一套解析）
static std::string NbstatNameFromPacket(const unsigned char* buf, int n) {
    if (n < 57) return "";
    int count = buf[56];
    if (count <= 0 || count > 20) return "";
    for (int i = 0; i < count; i++) {
        int off = 57 + i * 18;
        if (off + 18 > n) break;
        unsigned char suffix = buf[off + 15];
        // 注意：这里的 flags 是网络字节序（高字节在前），早年按小端读导致组名判断失效，
        // 于是界面上一堆设备显示成 "WORKGROUP"。
        unsigned short flags = (unsigned short)((buf[off + 16] << 8) | buf[off + 17]);
        if (suffix != 0x00) continue;     // 只要 workstation 名（00 组）
        if (flags & 0x8000) continue;     // 组名（工作组/域）不是机器名
        char name[16]{};
        memcpy(name, buf + off, 15);
        for (int k = 14; k >= 0 && name[k] == ' '; k--) name[k] = 0;
        std::string s(name);
        if (s == "WORKGROUP" || s == "MSHOME" || s == "__MSBROWSE__") continue;
        return s;
    }
    return "";
}

static std::string NbstatName(const std::string& ip, int timeoutMs = 350) {
    SOCKET s = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    if (s == INVALID_SOCKET) return "";
    DWORD tv = timeoutMs;
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, (char*)&tv, sizeof(tv));

    unsigned char q[50] = {0};
    q[0] = 0x82; q[1] = 0x28;
    q[5] = 0x01;
    q[12] = 0x20;
    q[13] = 'C'; q[14] = 'K';
    for (int i = 15; i < 45; i++) q[i] = 'A';
    q[45] = 0x00;
    q[46] = 0x00; q[47] = 0x21;
    q[48] = 0x00; q[49] = 0x01;

    sockaddr_in to{};
    to.sin_family = AF_INET;
    to.sin_port = htons(137);
    if (inet_pton(AF_INET, ip.c_str(), &to.sin_addr) != 1) { closesocket(s); return ""; }
    if (sendto(s, (char*)q, sizeof(q), 0, (sockaddr*)&to, sizeof(to)) <= 0) { closesocket(s); return ""; }

    unsigned char buf[1024]{};
    int n = recv(s, (char*)buf, sizeof(buf), 0);
    closesocket(s);
    return NbstatNameFromPacket(buf, n);
}
// ---- 局域网设备 ----
static std::string MacToStr(const BYTE* b, ULONG len) {
    if (len < 6) return "";
    char s[32]{};
    sprintf_s(s, "%02X-%02X-%02X-%02X-%02X-%02X", b[0], b[1], b[2], b[3], b[4], b[5]);
    return s;
}

struct LanHost { std::string ip, mac, name; bool alive = false; };

// ---------- 名称解析增强：广播 NBSTAT / LLMNR / mDNS ----------
// 只靠“单播 NBSTAT + 反向 DNS”，手机、打印机、Mac、Linux、IoT 基本拿不到名字，
// 企业网里关掉 NetBIOS 的 Windows 也一样，界面上就出现一片空白。
// 这里补三条通道（都是标准 DNS / NBNS 报文，自己拼包解包，不引入依赖）：
//   1) 广播 NBSTAT：一个请求，同网段所有 Windows 主机一起回报名字（最快、命中最高）
//   2) LLMNR（UDP 5355）：Win7+ 默认开启，NetBIOS 被关掉也能回
//   3) mDNS（UDP 5353）：苹果设备 / 打印机 / NAS / 智能家居

// 一次广播，收集所有 Windows 主机的 NetBIOS 名
static void NbstatBroadcastNames(const std::string& broadcastIp, int waitMs,
                                 std::map<std::string, std::string>& found) {
    SOCKET s = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    if (s == INVALID_SOCKET) return;
    BOOL bc = TRUE;
    setsockopt(s, SOL_SOCKET, SO_BROADCAST, (char*)&bc, sizeof(bc));
    DWORD tv = 150;
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, (char*)&tv, sizeof(tv));

    unsigned char q[50] = {0};
    q[0] = 0x82; q[1] = 0x28;
    q[5] = 0x01;
    q[12] = 0x20;
    q[13] = 'C'; q[14] = 'K';             // "*" + 15 个 0 的 NetBIOS 编码
    for (int i = 15; i < 45; i++) q[i] = 'A';
    q[46] = 0x00; q[47] = 0x21;           // QTYPE = NBSTAT
    q[48] = 0x00; q[49] = 0x01;

    sockaddr_in to{};
    to.sin_family = AF_INET;
    to.sin_port = htons(137);
    if (inet_pton(AF_INET, broadcastIp.c_str(), &to.sin_addr) != 1) { closesocket(s); return; }
    if (sendto(s, (char*)q, sizeof(q), 0, (sockaddr*)&to, sizeof(to)) <= 0) { closesocket(s); return; }

    DWORD start = GetTickCount();
    while (GetTickCount() - start < (DWORD)waitMs) {
        unsigned char buf[1200];
        sockaddr_in from{};
        int fl = sizeof(from);
        int n = recvfrom(s, (char*)buf, sizeof(buf), 0, (sockaddr*)&from, &fl);
        if (n < 57) continue;
        char ip[64]{};
        inet_ntop(AF_INET, &from.sin_addr, ip, sizeof(ip));
        std::string nm = NbstatNameFromPacket(buf, n);
        if (!nm.empty()) found[ip] = nm;
    }
    closesocket(s);
}

static void DnsPutName(std::vector<unsigned char>& p, const std::string& name) {
    size_t i = 0;
    while (i < name.size()) {
        size_t dot = name.find('.', i);
        if (dot == std::string::npos) dot = name.size();
        size_t len = dot - i;
        if (len > 0) {
            if (len > 63) len = 63;
            p.push_back((unsigned char)len);
            p.insert(p.end(), name.begin() + i, name.begin() + i + len);
        }
        i = dot + 1;
    }
    p.push_back(0);
}

// 读一个（可能带压缩指针的）DNS 名字；next 返回压缩指针之后的位置
static bool DnsReadName(const unsigned char* b, int n, int off, std::string& out, int* next) {
    out.clear();
    int p = off;
    bool jumped = false;
    int guard = 0;
    while (p >= 0 && p < n && guard++ < 64) {
        int len = b[p];
        if ((len & 0xC0) == 0xC0) {
            if (p + 1 >= n) return false;
            int ptr = ((len & 0x3F) << 8) | b[p + 1];
            if (!jumped) { if (next) *next = p + 2; jumped = true; }
            if (ptr >= n || ptr == p) break;
            p = ptr;
            continue;
        }
        if (len == 0) { if (!jumped && next) *next = p + 1; break; }
        if (p + 1 + len > n) return false;
        if (!out.empty()) out += '.';
        out.append((const char*)b + p + 1, len);
        p += 1 + len;
    }
    return !out.empty();
}

// 从 DNS 回应里取第一条 PTR 记录
static bool DnsParsePtr(const unsigned char* b, int n, std::string& out) {
    if (n < 12) return false;
    int qd = (b[4] << 8) | b[5];
    int tot = ((b[6] << 8) | b[7]) + ((b[8] << 8) | b[9]) + ((b[10] << 8) | b[11]);
    int p = 12;
    for (int i = 0; i < qd; i++) {
        int next = 0;
        std::string q;
        if (!DnsReadName(b, n, p, q, &next)) return false;
        p = next + 4;
    }
    for (int i = 0; i < tot; i++) {
        if (p + 12 > n) return false;
        int next = 0;
        std::string nm;
        if (!DnsReadName(b, n, p, nm, &next)) return false;
        if (next + 10 > n) return false;
        int type = (b[next] << 8) | b[next + 1];
        int rdlen = (b[next + 8] << 8) | b[next + 9];
        int rdoff = next + 10;
        if (type == 12 && rdlen > 0 && rdoff + rdlen <= n) {
            int nx2 = 0;
            if (DnsReadName(b, n, rdoff, out, &nx2)) return true;
        }
        p = rdoff + rdlen;
    }
    return false;
}

// 对单个 IP 发 PTR 查询：LLMNR 5355 / mDNS 5353（QU 位 = 要求单播回复）
static std::string DnsPtrLookup(const std::string& ip, int port, int timeoutMs, bool unicastBit) {
    unsigned int o1 = 0, o2 = 0, o3 = 0, o4 = 0;
    if (sscanf_s(ip.c_str(), "%u.%u.%u.%u", &o1, &o2, &o3, &o4) != 4) return "";
    if (o1 > 255 || o2 > 255 || o3 > 255 || o4 > 255) return "";
    std::string rev = std::to_string(o4) + "." + std::to_string(o3) + "." +
                      std::to_string(o2) + "." + std::to_string(o1) + ".in-addr.arpa";

    std::vector<unsigned char> q;
    unsigned short id = (unsigned short)(GetTickCount() ^ (GetCurrentThreadId() * 2654435761u));
    q.push_back((unsigned char)(id >> 8));
    q.push_back((unsigned char)(id & 0xFF));
    q.push_back(0); q.push_back(0);        // flags：标准查询
    q.push_back(0); q.push_back(1);        // QDCOUNT
    q.push_back(0); q.push_back(0);        // ANCOUNT
    q.push_back(0); q.push_back(0);        // NSCOUNT
    q.push_back(0); q.push_back(0);        // ARCOUNT
    DnsPutName(q, rev);
    q.push_back(0); q.push_back(12);       // QTYPE = PTR
    q.push_back(unicastBit ? 0x80 : 0x00);
    q.push_back(1);                        // QCLASS = IN（mDNS 的 QU 位在最高字节）

    SOCKET s = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    if (s == INVALID_SOCKET) return "";
    DWORD tv = (DWORD)timeoutMs;
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, (char*)&tv, sizeof(tv));

    sockaddr_in to{};
    to.sin_family = AF_INET;
    to.sin_port = htons((u_short)port);
    if (inet_pton(AF_INET, ip.c_str(), &to.sin_addr) != 1) { closesocket(s); return ""; }

    std::string result;
    if (sendto(s, (char*)q.data(), (int)q.size(), 0, (sockaddr*)&to, sizeof(to)) > 0) {
        unsigned char buf[2048];
        int n = recv(s, (char*)buf, sizeof(buf), 0);
        if (n > 12) {
            std::string nm;
            if (DnsParsePtr(buf, n, nm)) result = nm;
        }
    }
    closesocket(s);
    return result;
}

// 显示用：去掉末尾的点与域名后缀（xxx.corp.local -> xxx）
static std::string TrimHostName(const std::string& raw) {
    std::string h = raw;
    while (!h.empty() && (h.back() == '.' || h.back() == ' ')) h.pop_back();
    size_t dot = h.find('.');
    if (dot != std::string::npos) h = h.substr(0, dot);
    return h;
}

// 只保留能当“设备”展示的单播地址：过滤组播 / 广播 / 环回 / 网络地址
static bool IsUsableLanIp(const std::string& ip) {
    unsigned int a = 0, b = 0, c = 0, d = 0;
    if (sscanf_s(ip.c_str(), "%u.%u.%u.%u", &a, &b, &c, &d) != 4) return false;
    if (a > 255 || b > 255 || c > 255 || d > 255) return false;
    if (a == 0 || a == 127 || a >= 224) return false;   // 0/8、环回、组播与保留段
    if (d == 0 || d == 255) return false;               // /24 的网络地址与广播地址
    return true;
}

static std::vector<LanHost> ReadArpTable() {
    std::vector<LanHost> out;
    PMIB_IPNET_TABLE2 table = nullptr;
    if (GetIpNetTable2(AF_INET, &table) != NO_ERROR) return out;
    std::map<std::string, size_t> idx;
    for (ULONG i = 0; i < table->NumEntries; i++) {
        auto& e = table->Table[i];
        char ip[64]{};
        inet_ntop(AF_INET, &e.Address.Ipv4.sin_addr, ip, sizeof(ip));
        LanHost h;
        h.ip = ip;
        h.mac = MacToStr(e.PhysicalAddress, e.PhysicalAddressLength);
        h.alive = (e.State != NlnsUnreachable && e.State != NlnsIncomplete);
        if (h.mac.empty() || h.mac == "00-00-00-00-00-00") continue;
        out.push_back(h);
    }
    FreeMibTable(table);
    return out;
}

// 由本机 IP + 掩码算出 /24 网段（超过 254 台的网段只扫前 254）
static bool ComputeSubnet(std::string& prefix) {
    NetInfo ni = GetNetInfo();
    if (ni.ip.empty()) return false;
    auto pos = ni.ip.find_last_of('.');
    if (pos == std::string::npos) return false;
    prefix = ni.ip.substr(0, pos);
    return true;
}

// 本机所有 IPv4（用于识别“这台就是我”）
static std::set<std::string> LocalIpv4Set() {
    std::set<std::string> out;
    ULONG size = 32 * 1024;
    std::vector<BYTE> buf(size);
    ULONG flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
    ULONG ret = GetAdaptersAddresses(AF_INET, flags, nullptr, (IP_ADAPTER_ADDRESSES*)buf.data(), &size);
    if (ret == ERROR_BUFFER_OVERFLOW) {
        buf.resize(size);
        ret = GetAdaptersAddresses(AF_INET, flags, nullptr, (IP_ADAPTER_ADDRESSES*)buf.data(), &size);
    }
    if (ret == NO_ERROR) {
        for (auto* a = (IP_ADAPTER_ADDRESSES*)buf.data(); a; a = a->Next) {
            for (auto* u = a->FirstUnicastAddress; u; u = u->Next) {
                if (u->Address.lpSockaddr->sa_family != AF_INET) continue;
                char b[64]{};
                inet_ntop(AF_INET, &((sockaddr_in*)u->Address.lpSockaddr)->sin_addr, b, sizeof(b));
                out.insert(b);
            }
        }
    }
    return out;
}

static std::string LocalComputerName() {
    wchar_t buf[256]{};
    DWORD n = 255;
    if (GetComputerNameW(buf, &n)) return ToUtf8(buf);
    return "";
}

// DNS 反向解析（在分离线程里做，主流程只等有限时间，宁可放弃也不卡死）
struct NameResolveState {
    std::mutex mu;
    std::map<std::string, std::string> found;
};

static void ResolveNamesByDns(std::map<std::string, LanHost>& hosts, int waitMs) {
    std::vector<std::string> pending;
    for (auto& kv : hosts) {
        if (kv.second.name.empty()) pending.push_back(kv.first);
    }
    if (pending.empty()) return;
    if (pending.size() > 120) pending.resize(120);

    auto st = std::make_shared<NameResolveState>();
    for (auto& ip : pending) {
        std::thread([st, ip]() {
            sockaddr_in sa{};
            sa.sin_family = AF_INET;
            if (inet_pton(AF_INET, ip.c_str(), &sa.sin_addr) != 1) return;
            char host[NI_MAXHOST]{};
            if (getnameinfo((sockaddr*)&sa, sizeof(sa), host, sizeof(host), nullptr, 0, NI_NAMEREQD) == 0) {
                std::string h = host;
                auto dot = h.find('.');
                if (dot != std::string::npos) h = h.substr(0, dot);
                std::lock_guard<std::mutex> lk(st->mu);
                st->found[ip] = h;
            }
        }).detach();
    }

    int waited = 0;
    while (waited < waitMs) {
        {
            std::lock_guard<std::mutex> lk(st->mu);
            if (st->found.size() >= pending.size()) break;
        }
        Sleep(50);
        waited += 50;
    }
    std::lock_guard<std::mutex> lk(st->mu);
    for (auto& kv : st->found) {
        auto it = hosts.find(kv.first);
        if (it != hosts.end() && it->second.name.empty()) it->second.name = kv.second;
    }
}
// 统一名称解析：广播 NBSTAT -> 单播 NBSTAT -> LLMNR / mDNS -> 反向 DNS
// 目标：能拿到的都拿到，拿不到的不要拖慢整体（整体预算约 2 秒，线程数按目标数放大）
static void ResolveLanNames(std::map<std::string, LanHost>& hosts, const std::string& prefix) {
    // ① 广播 NBSTAT：一个请求，同网段 Windows 主机一起回报名字
    {
        std::map<std::string, std::string> found;
        NbstatBroadcastNames(prefix + ".255", 600, found);
        for (auto& kv : found) {
            auto it = hosts.find(kv.first);
            if (it != hosts.end() && it->second.name.empty()) it->second.name = kv.second;
        }
    }

    // ② 单播 NBSTAT：只补还空着的（广播被禁、跨 VLAN 的个别主机）
    {
        std::vector<LanHost*> targets;
        for (auto& kv : hosts) if (kv.second.name.empty()) targets.push_back(&kv.second);
        std::mutex mu;
        size_t idx = 0;
        std::vector<std::thread> th;
        int nthreads = (int)std::min<size_t>(32, targets.size());
        for (int t = 0; t < nthreads; t++) {
            th.emplace_back([&]() {
                for (;;) {
                    LanHost* h = nullptr;
                    {
                        std::lock_guard<std::mutex> lk(mu);
                        if (idx >= targets.size()) return;
                        h = targets[idx++];
                    }
                    std::string nm = NbstatName(h->ip, 300);
                    if (!nm.empty()) {
                        std::lock_guard<std::mutex> lk(mu);
                        if (h->name.empty()) h->name = nm;
                    }
                }
            });
        }
        for (auto& w : th) w.join();
    }

    // ③ LLMNR（UDP 5355）与 mDNS（UDP 5353）：手机 / 打印机 / 苹果设备 / Linux / IoT
    {
        std::vector<LanHost*> targets;
        for (auto& kv : hosts) if (kv.second.name.empty()) targets.push_back(&kv.second);
        std::mutex mu;
        size_t idx = 0;
        std::vector<std::thread> th;
        int nthreads = (int)std::min<size_t>(48, targets.size());
        for (int t = 0; t < nthreads; t++) {
            th.emplace_back([&]() {
                for (;;) {
                    LanHost* h = nullptr;
                    {
                        std::lock_guard<std::mutex> lk(mu);
                        if (idx >= targets.size()) return;
                        h = targets[idx++];
                    }
                    std::string nm = TrimHostName(DnsPtrLookup(h->ip, 5355, 260, false));
                    if (nm.empty()) nm = TrimHostName(DnsPtrLookup(h->ip, 5353, 300, true));
                    if (!nm.empty()) {
                        std::lock_guard<std::mutex> lk(mu);
                        if (h->name.empty()) h->name = nm;
                    }
                }
            });
        }
        for (auto& w : th) w.join();
    }

    // ④ 反向 DNS 兜底（域内机器通常有 PTR 记录）
    ResolveNamesByDns(hosts, 600);
}

static std::string LanScanJson(bool deep) {
    std::string prefix;
    if (!ComputeSubnet(prefix)) return "{\"error\":\"无法确定本机网段\"}";

    std::map<std::string, LanHost> hosts;
    for (auto& h : ReadArpTable()) hosts[h.ip] = h;

    int probed = 0, aliveCount = 0;
    if (deep) {
        // 并发探测：32 线程，单次 400ms 超时（254 个地址约 3 秒扫完）
        std::mutex mu;
        std::vector<std::thread> workers;
        for (int t = 0; t < 32; t++) {
            workers.emplace_back([&, t]() {
                for (int h = 1 + t; h <= 254; h += 32) {
                    std::string ip = prefix + "." + std::to_string(h);
                    DWORD rtt = 0;
                    bool ok = PingHost(ip, 400, &rtt);
                    std::lock_guard<std::mutex> lk(mu);
                    probed++;
                    if (ok) {
                        aliveCount++;
                        if (hosts.find(ip) == hosts.end()) {
                            LanHost lh; lh.ip = ip; lh.alive = true;
                            hosts[ip] = lh;
                        } else {
                            hosts[ip].alive = true;
                        }
                    }
                }
            });
        }
        for (auto& w : workers) w.join();

        // 探测后重读 ARP，补齐 MAC
        for (auto& h : ReadArpTable()) {
            auto it = hosts.find(h.ip);
            if (it != hosts.end() && it->second.mac.empty()) it->second.mac = h.mac;
            else if (it == hosts.end()) hosts[h.ip] = h;
        }
    }


    // 名称解析：广播 NBSTAT → 单播 NBSTAT → LLMNR / mDNS → 反向 DNS（总预算约 2 秒）
    ResolveLanNames(hosts, prefix);

    // 把本机自身补进列表（ARP 表不包含自己，所以之前看不到自己的电脑名）
    {
        auto locals = LocalIpv4Set();
        std::string me = LocalComputerName();
        for (auto& ip : locals) {
            if (ip.rfind(prefix + ".", 0) != 0) continue;
            auto it = hosts.find(ip);
            if (it == hosts.end()) {
                LanHost lh;
                lh.ip = ip;
                lh.alive = true;
                lh.name = me;
                hosts[ip] = lh;
            } else if (it->second.name.empty()) {
                it->second.name = me;
            }
        }
    }
    std::ostringstream o;
    o << "{\"subnet\":\"" << prefix << ".0/24\",\"probed\":" << probed
      << ",\"alive\":" << aliveCount << ",\"items\":[";
    bool first = true;
    int shown = 0;
    for (auto& kv : hosts) {
        if (!kv.second.alive && kv.second.mac.empty()) continue;
        if (!IsUsableLanIp(kv.first)) continue;      // 组播/广播地址不是设备
        if (!first) o << ",";
        first = false;
        shown++;
        o << "{\"ip\":\"" << JsonEscape(kv.second.ip) << "\""
          << ",\"mac\":\"" << JsonEscape(kv.second.mac) << "\""
          << ",\"name\":\"" << JsonEscape(kv.second.name) << "\""
          << ",\"alive\":" << (kv.second.alive ? "true" : "false") << "}";
        if (shown >= 300) break;
    }
    o << "],\"count\":" << shown << "}";
    return o.str();
}

// ---- 测速 ----
static std::string SpeedTestJson(int downMB, int upMB) {
    std::ostringstream o;
    o << "{";

    // 延迟
    DWORD rtt = 0;
    bool pingOk = PingHost("223.5.5.5", 1500, &rtt);
    o << "\"latencyMs\":" << (pingOk ? (int)rtt : -1);

    // 下载
    if (downMB > 0) {
        std::wstring url = L"https://speed.cloudflare.com/__down?bytes=" +
                           std::to_wstring((long long)downMB * 1024 * 1024);
        HttpResult r = HttpRequest(url, nullptr, 60000, false);
        double mbps = (r.elapsedMs > 0) ? (r.bytes * 8.0 / (r.elapsedMs / 1000.0) / 1e6) : 0;
        o << ",\"download\":{\"ok\":" << (r.ok && r.bytes > 0 ? "true" : "false")
          << ",\"mbps\":" << (int)(mbps + 0.5)
          << ",\"bytes\":" << r.bytes
          << ",\"ms\":" << r.elapsedMs
          << ",\"status\":" << r.status << "}";
    }

    // 上传
    if (upMB > 0) {
        std::string payload((size_t)upMB * 1024 * 1024, 'x');
        HttpResult r = HttpRequest(L"https://speed.cloudflare.com/__up", &payload, 60000, false);
        double mbps = (r.elapsedMs > 0) ? (payload.size() * 8.0 / (r.elapsedMs / 1000.0) / 1e6) : 0;
        o << ",\"upload\":{\"ok\":" << (r.ok ? "true" : "false")
          << ",\"mbps\":" << (int)(mbps + 0.5)
          << ",\"ms\":" << r.elapsedMs
          << ",\"status\":" << r.status << "}";
    }

    o << "}";
    return o.str();
}



// ---- 本机监听端口 ----
static std::string PortsJson() {
    std::ostringstream o;
    o << "{\"tcp\":[";

    PMIB_TCPTABLE_OWNER_PID tcp = nullptr;
    DWORD size = 0;
    bool first = true;
    if (GetExtendedTcpTable(nullptr, &size, FALSE, AF_INET, TCP_TABLE_OWNER_PID_LISTENER, 0) == ERROR_INSUFFICIENT_BUFFER) {
        tcp = (PMIB_TCPTABLE_OWNER_PID)malloc(size);
        if (tcp && GetExtendedTcpTable(tcp, &size, FALSE, AF_INET, TCP_TABLE_OWNER_PID_LISTENER, 0) == NO_ERROR) {
            for (DWORD i = 0; i < tcp->dwNumEntries; i++) {
                auto& e = tcp->table[i];
                int port = ntohs((u_short)e.dwLocalPort);
                char ip[64]{}; in_addr a{}; a.S_un.S_addr = e.dwLocalAddr;
                inet_ntop(AF_INET, &a, ip, sizeof(ip));
                if (!first) o << ",";
                first = false;
                o << "{\"port\":" << port << ",\"addr\":\"" << ip << "\",\"pid\":" << e.dwOwningPid << "}";
            }
        }
        free(tcp);
    }
    o << "],\"udp\":[";

    PMIB_UDPTABLE_OWNER_PID udp = nullptr;
    size = 0;
    first = true;
    if (GetExtendedUdpTable(nullptr, &size, FALSE, AF_INET, UDP_TABLE_OWNER_PID, 0) == ERROR_INSUFFICIENT_BUFFER) {
        udp = (PMIB_UDPTABLE_OWNER_PID)malloc(size);
        if (udp && GetExtendedUdpTable(udp, &size, FALSE, AF_INET, UDP_TABLE_OWNER_PID, 0) == NO_ERROR) {
            for (DWORD i = 0; i < udp->dwNumEntries; i++) {
                auto& e = udp->table[i];
                int port = ntohs((u_short)e.dwLocalPort);
                if (!first) o << ",";
                first = false;
                o << "{\"port\":" << port << ",\"pid\":" << e.dwOwningPid << "}";
            }
        }
        free(udp);
    }
    o << "]}";
    return o.str();
}

// ---- Wi-Fi 状态 ----
#include <wlanapi.h>
#pragma comment(lib, "wlanapi.lib")

static std::string WifiJson() {
    DWORD ver = 0;
    HANDLE h = nullptr;
    if (WlanOpenHandle(2, nullptr, &ver, &h) != ERROR_SUCCESS)
        return "{\"ok\":false,\"error\":\"WLAN 服务不可用\"}";

    PWLAN_INTERFACE_INFO_LIST list = nullptr;
    if (WlanEnumInterfaces(h, nullptr, &list) != ERROR_SUCCESS) {
        WlanCloseHandle(h, nullptr);
        return "{\"ok\":false,\"error\":\"枚举无线网卡失败\"}";
    }

    std::ostringstream o;
    o << "{\"ok\":true,\"interfaces\":[";
    bool first = true;
    for (DWORD i = 0; i < list->dwNumberOfItems; i++) {
        auto& it = list->InterfaceInfo[i];
        WLAN_CONNECTION_ATTRIBUTES* ca = nullptr;
        DWORD sz = 0;
        if (WlanQueryInterface(h, &it.InterfaceGuid, wlan_intf_opcode_current_connection,
                               nullptr, &sz, (PVOID*)&ca, nullptr) != ERROR_SUCCESS || !ca) continue;

        std::string ssid;
        DWORD len = ca->wlanAssociationAttributes.dot11Ssid.uSSIDLength;
        for (DWORD k = 0; k < len && k < 32; k++) ssid += (char)ca->wlanAssociationAttributes.dot11Ssid.ucSSID[k];

        if (!first) o << ",";
        first = false;
        o << "{\"name\":\"" << JsonEscape(ToUtf8(it.strInterfaceDescription)) << "\""
          << ",\"ssid\":\"" << JsonEscape(ssid) << "\""
          << ",\"signal\":" << (int)ca->wlanAssociationAttributes.wlanSignalQuality
          << ",\"rxMbps\":" << (ca->wlanAssociationAttributes.ulRxRate / 1000)
          << ",\"txMbps\":" << (ca->wlanAssociationAttributes.ulTxRate / 1000)
          << ",\"state\":" << (int)ca->isState
          << "}";
        WlanFreeMemory(ca);
    }
    o << "]}";
    WlanFreeMemory(list);
    WlanCloseHandle(h, nullptr);
    return o.str();
}

// ---- Wake-on-LAN ----
static std::string WolJson(const std::string& macStr) {
    unsigned int b[6] = {0};
    if (sscanf_s(macStr.c_str(), "%x-%x-%x-%x-%x-%x", &b[0], &b[1], &b[2], &b[3], &b[4], &b[5]) != 6 &&
        sscanf_s(macStr.c_str(), "%x:%x:%x:%x:%x:%x", &b[0], &b[1], &b[2], &b[3], &b[4], &b[5]) != 6) {
        return "{\"ok\":false,\"error\":\"MAC 格式不正确\"}";
    }
    unsigned char packet[102];
    memset(packet, 0xFF, 6);
    for (int i = 0; i < 16; i++)
        for (int j = 0; j < 6; j++) packet[6 + i * 6 + j] = (unsigned char)b[j];

    SOCKET s = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    if (s == INVALID_SOCKET) return "{\"ok\":false,\"error\":\"创建套接字失败\"}";
    BOOL bc = TRUE;
    setsockopt(s, SOL_SOCKET, SO_BROADCAST, (char*)&bc, sizeof(bc));

    sockaddr_in to{};
    to.sin_family = AF_INET;
    to.sin_port = htons(9);
    to.sin_addr.s_addr = INADDR_BROADCAST;

    int sent = sendto(s, (char*)packet, sizeof(packet), 0, (sockaddr*)&to, sizeof(to));
    closesocket(s);
    return sent > 0 ? "{\"ok\":true}" : "{\"ok\":false,\"error\":\"发送失败\"}";
}
// ---------- 绿盾 DLP 控制 ----------
static const wchar_t* kLdSvc[] = { L"LdMFilter", L"Ldcore", L"ldnetmon", L"LdTDI", L"ldwfp" };
static const int kLdSvcCount = 5;

static DWORD SvcStateOf(const wchar_t* name) {
    SC_HANDLE scm = OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT);
    if (!scm) return 0;
    DWORD state = 0;
    SC_HANDLE svc = OpenServiceW(scm, name, SERVICE_QUERY_STATUS);
    if (svc) {
        SERVICE_STATUS ss{};
        if (QueryServiceStatus(svc, &ss)) state = ss.dwCurrentState;
        CloseServiceHandle(svc);
    }
    CloseServiceHandle(scm);
    return state;
}

static int CountLdProcesses() {
    int n = 0;
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return 0;
    PROCESSENTRY32W pe{};
    pe.dwSize = sizeof(pe);
    if (Process32FirstW(snap, &pe)) {
        do {
            std::wstring nm = pe.szExeFile;
            if (nm.rfind(L"Ld", 0) == 0) n++;
        } while (Process32NextW(snap, &pe));
    }
    CloseHandle(snap);
    return n;
}

static void KillLdProcesses(int* killed) {
    *killed = 0;
    for (int pass = 0; pass < 2; pass++) {
        HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == INVALID_HANDLE_VALUE) return;
        PROCESSENTRY32W pe{};
        pe.dwSize = sizeof(pe);
        if (Process32FirstW(snap, &pe)) {
            do {
                std::wstring nm = pe.szExeFile;
                if (nm.rfind(L"Ld", 0) != 0) continue;
                if (nm == L"LdMFilter.sys") continue;
                HANDLE h = OpenProcess(PROCESS_TERMINATE, FALSE, pe.th32ProcessID);
                if (h) {
                    if (TerminateProcess(h, 0)) (*killed)++;
                    CloseHandle(h);
                }
            } while (Process32NextW(snap, &pe));
        }
        CloseHandle(snap);
        if (pass == 0) Sleep(600);   // 二次清扫，处理被守护进程拉起的
    }
}

static std::string LdStatusJson() {
    std::ostringstream o;
    o << "{\"services\":[";
    int running = 0;
    for (int i = 0; i < kLdSvcCount; i++) {
        DWORD st = SvcStateOf(kLdSvc[i]);
        if (st == SERVICE_RUNNING) running++;
        if (i) o << ",";
        o << "{\"name\":\"" << ToUtf8(kLdSvc[i]) << "\",\"state\":" << st << "}";
    }
    int procs = CountLdProcesses();
    o << "],\"runningServices\":" << running
      << ",\"totalServices\":" << kLdSvcCount
      << ",\"processes\":" << procs
      << ",\"enabled\":" << ((running > 0 || procs > 0) ? "true" : "false")
      << "}";
    return o.str();
}

static std::string LdCtlJson(bool doStart) {
    std::ostringstream o;
    o << "{\"ok\":true,\"action\":\"" << (doStart ? "start" : "stop") << "\",\"steps\":[";

    bool first = true;
    auto step = [&](const std::string& name, bool ok, const std::string& msg) {
        if (!first) o << ",";
        first = false;
        o << "{\"name\":\"" << JsonEscape(name) << "\",\"ok\":" << (ok ? "true" : "false")
          << ",\"msg\":\"" << JsonEscape(msg) << "\"}";
    };

    if (!doStart) {
        // 1) 停用户态进程（先停守护，避免被拉起）
        int killed = 0;
        KillLdProcesses(&killed);
        step("用户态进程", killed > 0, "终止 " + std::to_string(killed) + " 个进程");

        // 2) 按依赖倒序停服务
        for (int i = kLdSvcCount - 1; i >= 1; i--) {
            SC_HANDLE scm = OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT);
            bool ok = false;
            std::string msg = "服务不存在";
            if (scm) {
                SC_HANDLE svc = OpenServiceW(scm, kLdSvc[i], SERVICE_STOP | SERVICE_QUERY_STATUS);
                if (svc) {
                    SERVICE_STATUS ss{};
                    ok = ControlService(svc, SERVICE_CONTROL_STOP, &ss) != FALSE;
                    if (!ok) {
                        DWORD e = GetLastError();
                        msg = (e == ERROR_SERVICE_NOT_ACTIVE) ? "已是停止状态" : ("错误码 " + std::to_string(e));
                        ok = (e == ERROR_SERVICE_NOT_ACTIVE);
                    } else {
                        msg = "已停止";
                    }
                    CloseServiceHandle(svc);
                }
                CloseServiceHandle(scm);
            }
            step(ToUtf8(kLdSvc[i]), ok, msg);
        }

        // 3) 卸载加密过滤驱动（minifilter 只能用 fltmc）
        DWORD code = 0;
        std::string out = RunCmd(L"fltmc unload LdMFilter", &code);
        bool unloaded = (out.find("成功") != std::string::npos) || (out.find("success") != std::string::npos);
        if (!unloaded && SvcStateOf(L"LdMFilter") != SERVICE_RUNNING) unloaded = true;
        step("LdMFilter 加密驱动", unloaded, unloaded ? "已卸载" : ("卸载失败: " + out.substr(0, 80)));
    } else {
        // 1) 重新加载加密过滤驱动
        DWORD code = 0;
        std::string out = RunCmd(L"fltmc load LdMFilter", &code);
        bool loaded = (SvcStateOf(L"LdMFilter") == SERVICE_RUNNING) ||
                      out.find("成功") != std::string::npos || out.find("success") != std::string::npos;
        step("LdMFilter 加密驱动", loaded, loaded ? "已加载" : ("加载失败: " + out.substr(0, 80)));

        // 2) 启动服务
        for (int i = 1; i < kLdSvcCount; i++) {
            SC_HANDLE scm = OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT);
            bool ok = false;
            std::string msg = "服务不存在";
            if (scm) {
                SC_HANDLE svc = OpenServiceW(scm, kLdSvc[i], SERVICE_START | SERVICE_QUERY_STATUS);
                if (svc) {
                    ok = StartServiceW(svc, 0, nullptr) != FALSE;
                    if (!ok) {
                        DWORD e = GetLastError();
                        msg = (e == ERROR_SERVICE_ALREADY_RUNNING) ? "已在运行" : ("错误码 " + std::to_string(e));
                        ok = (e == ERROR_SERVICE_ALREADY_RUNNING);
                    } else {
                        msg = "已启动";
                    }
                    CloseServiceHandle(svc);
                }
                CloseServiceHandle(scm);
            }
            step(ToUtf8(kLdSvc[i]), ok, msg);
        }

        // 3) 拉起客户端主程序（若存在）
        std::wstring exe = L"C:\\Inetpub\\ftproot\\Tipray\\LdTerm\\LdTerm.exe";
        if (GetFileAttributesW(exe.c_str()) != INVALID_FILE_ATTRIBUTES) {
            STARTUPINFOW si{};
            si.cb = sizeof(si);
            PROCESS_INFORMATION pi{};
            std::wstring cmd = L"\"" + exe + L"\"";
            if (CreateProcessW(nullptr, &cmd[0], nullptr, nullptr, FALSE, 0, nullptr, nullptr, &si, &pi)) {
                CloseHandle(pi.hProcess);
                CloseHandle(pi.hThread);
                step("LdTerm 客户端", true, "已启动");
            } else {
                step("LdTerm 客户端", false, "启动失败");
            }
        }
    }

    o << "],\"status\":" << LdStatusJson() << "}";
    return o.str();
}


// ---------- 蓝屏诊断 ----------
struct DumpInfo {
    std::wstring name;
    unsigned long long size = 0;
    FILETIME ft{};
    DWORD bugcheck = 0;
    bool parsed = false;
};

// 从 minidump 里取 BugCheck 码：遍历流目录找 ExceptionStream(6)，其 ExceptionRecord.ExceptionCode 即错误码
static DWORD ReadDumpBugcheck(const std::wstring& path) {
    std::ifstream f(path, std::ios::binary);
    if (!f) return 0;
    char hdr[32]{};
    f.read(hdr, 32);
    if (f.gcount() < 32) return 0;
    if (*(unsigned long*)hdr != 0x504D444Du) return 0;   // 'MDMP'

    unsigned long numStreams = *(unsigned long*)(hdr + 8);
    unsigned long dirRva = *(unsigned long*)(hdr + 12);
    if (numStreams == 0 || numStreams > 64 || dirRva == 0) return 0;

    f.seekg(dirRva);
    for (unsigned long i = 0; i < numStreams; i++) {
        unsigned long type = 0, sz = 0, rva = 0;
        f.read((char*)&type, 4); f.read((char*)&sz, 4); f.read((char*)&rva, 4);
        if (!f) return 0;
        if (type == 6 && sz >= 16) {                      // ExceptionStream
            f.seekg(rva + 8);                             // 跳过 ThreadId + 对齐
            DWORD code = 0;
            f.read((char*)&code, 4);
            return code;
        }
    }
    return 0;
}

static const char* BugcheckName(DWORD code) {
    switch (code) {
        case 0x0000000A: return "IRQL_NOT_LESS_OR_EQUAL";
        case 0x0000001A: return "MEMORY_MANAGEMENT";
        case 0x0000001E: return "KMODE_EXCEPTION_NOT_HANDLED";
        case 0x0000003B: return "SYSTEM_SERVICE_EXCEPTION";
        case 0x00000050: return "PAGE_FAULT_IN_NONPAGED_AREA";
        case 0x0000007E: return "SYSTEM_THREAD_EXCEPTION_NOT_HANDLED";
        case 0x0000008E: return "KERNEL_MODE_EXCEPTION_NOT_HANDLED";
        case 0x0000009F: return "DRIVER_POWER_STATE_FAILURE";
        case 0x000000D1: return "DRIVER_IRQL_NOT_LESS_OR_EQUAL";
        case 0x000000EF: return "CRITICAL_PROCESS_DIED";
        case 0x00000124: return "WHEA_UNCORRECTABLE_ERROR";
        case 0x00000133: return "DPC_WATCHDOG_VIOLATION";
        case 0x00000139: return "KERNEL_SECURITY_CHECK_FAILURE";
        case 0x00000154: return "UNEXPECTED_STORE_EXCEPTION";
        case 0x000000C2: return "BAD_POOL_CALLER";
        case 0x00000019: return "BAD_POOL_HEADER";
        default: return "";
    }
}

static const char* BugcheckHint(DWORD code) {
    switch (code) {
        case 0x0000000A:
        case 0x000000D1: return "驱动访问了非法内存地址，常见于网卡/显卡/杀软驱动版本不匹配";
        case 0x0000001A:
        case 0x00000050: return "内存或页表异常，优先做内存检测、检查虚拟内存设置";
        case 0x0000001E:
        case 0x0000003B:
        case 0x0000007E:
        case 0x0000008E: return "内核态异常，多为第三方驱动或系统文件损坏";
        case 0x0000009F: return "电源状态切换失败，常见于休眠/唤醒、电源管理驱动";
        case 0x000000EF: return "关键系统进程被终止，常见于杀软误杀或系统文件损坏";
        case 0x00000124: return "硬件层面报错（CPU/内存/供电），需检查散热与内存条";
        case 0x00000133: return "某驱动长时间占用 CPU，常见于存储/网卡驱动";
        case 0x00000139: return "内核数据结构被破坏，常见于驱动冲突或超频";
        case 0x00000154: return "存储栈异常，检查磁盘健康与驱动";
        case 0x000000C2:
        case 0x00000019: return "内存池被破坏，多为驱动 Bug 或内存故障";
        default: return "未知错误码，建议从最近安装的驱动与硬件变化排查";
    }
}

static std::vector<DumpInfo> ListMinidumps() {
    std::vector<DumpInfo> out;
    WIN32_FIND_DATAW fd{};
    HANDLE h = FindFirstFileW(L"C:\\Windows\\Minidump\\*.dmp", &fd);
    if (h == INVALID_HANDLE_VALUE) return out;
    do {
        DumpInfo d;
        d.name = fd.cFileName;
        d.size = ((unsigned long long)fd.nFileSizeHigh << 32) | fd.nFileSizeLow;
        d.ft = fd.ftLastWriteTime;
        d.bugcheck = ReadDumpBugcheck(L"C:\\Windows\\Minidump\\" + d.name);
        d.parsed = d.bugcheck != 0;
        out.push_back(d);
    } while (FindNextFileW(h, &fd));
    FindClose(h);
    std::sort(out.begin(), out.end(), [](const DumpInfo& a, const DumpInfo& b) {
        return CompareFileTime(&a.ft, &b.ft) > 0;
    });
    return out;
}

static std::string BsodScanJson() {
    std::ostringstream o;
    auto dumps = ListMinidumps();

    DWORD dumpEnabled = 0, autoReboot = 1, overwrite = 1;
    RegReadDword(HKEY_LOCAL_MACHINE, L"SYSTEM\\CurrentControlSet\\Control\\CrashControl", L"CrashDumpEnabled", dumpEnabled);
    RegReadDword(HKEY_LOCAL_MACHINE, L"SYSTEM\\CurrentControlSet\\Control\\CrashControl", L"AutoReboot", autoReboot);
    RegReadDword(HKEY_LOCAL_MACHINE, L"SYSTEM\\CurrentControlSet\\Control\\CrashControl", L"Overwrite", overwrite);

    unsigned long long pagefileSize = 0;
    WIN32_FILE_ATTRIBUTE_DATA fad{};
    if (GetFileAttributesExW(L"C:\\pagefile.sys", GetFileExInfoStandard, &fad))
        pagefileSize = ((unsigned long long)fad.nFileSizeHigh << 32) | fad.nFileSizeLow;

    ULARGE_INTEGER freeBytes{}, totalBytes{};
    GetDiskFreeSpaceExW(L"C:\\", &freeBytes, &totalBytes, nullptr);
    double freePct = totalBytes.QuadPart ? (double)freeBytes.QuadPart * 100.0 / totalBytes.QuadPart : 0;

    o << "{\"dumps\":[";
    for (size_t i = 0; i < dumps.size() && i < 20; i++) {
        auto& d = dumps[i];
        SYSTEMTIME st{}; FILETIME lt = d.ft;
        FileTimeToLocalFileTime(&d.ft, &lt); FileTimeToSystemTime(&lt, &st);
        char ts[32]{};
        sprintf_s(ts, "%04d-%02d-%02d %02d:%02d", st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute);
        if (i) o << ",";
        o << "{\"name\":\"" << JsonEscape(ToUtf8(d.name)) << "\""
          << ",\"size\":" << d.size
          << ",\"time\":\"" << ts << "\""
          << ",\"code\":" << d.bugcheck
          << ",\"codeStr\":\"" << (d.parsed ? BugcheckName(d.bugcheck) : "") << "\""
          << ",\"hint\":\"" << JsonEscape(BugcheckHint(d.bugcheck)) << "\"}";
    }
    o << "],\"dumpCount\":" << dumps.size()
      << ",\"crashDumpEnabled\":" << dumpEnabled
      << ",\"autoReboot\":" << (autoReboot ? 1 : 0)
      << ",\"overwrite\":" << (overwrite ? 1 : 0)
      << ",\"pagefileGB\":" << (pagefileSize / 1073741824ULL)
      << ",\"freePct\":" << (int)(freePct + 0.5)
      << ",\"checks\":[";

    bool first = true;
    auto check = [&](const char* id, const char* name, const char* status, const std::string& detail,
                     bool fixable, const char* fixLabel) {
        if (!first) o << ",";
        first = false;
        o << "{\"id\":\"" << id << "\",\"name\":\"" << JsonEscape(name) << "\",\"status\":\"" << status
          << "\",\"detail\":\"" << JsonEscape(detail) << "\",\"fixable\":" << (fixable ? "true" : "false")
          << ",\"fixLabel\":\"" << JsonEscape(fixLabel ? fixLabel : "") << "\"}";
    };

    // 1 转储开关
    if (dumpEnabled == 0)
        check("dump-off", "崩溃转储已关闭", "err", "蓝屏后不会生成转储文件，无法定位原因", true, "启用小内存转储");
    else
        check("dump-on", "崩溃转储已启用", "ok",
              dumpEnabled == 1 ? "完整内存转储" : (dumpEnabled == 2 ? "内核内存转储" : "小内存转储"), false, "");

    // 2 自动重启
    check("autoreboot", autoReboot ? "蓝屏后自动重启已开启" : "蓝屏后自动重启已关闭", autoReboot ? "ok" : "warn",
          autoReboot ? "故障后会自动恢复" : "蓝屏后会停留在错误页，需手动重启", true, autoReboot ? "" : "恢复自动重启");

    // 3 转储文件堆积
    if (dumps.empty())
        check("dumps-none", "没有历史蓝屏转储", "ok", "未发现 minidump 文件", false, "");
    else {
        std::string s = "发现 " + std::to_string(dumps.size()) + " 个转储文件";
        if (dumps.size() >= 5) s += "，建议分析后清理，避免占用空间";
        check("dumps-left", "存在历史蓝屏转储", dumps.size() >= 5 ? "warn" : "info", s, true, "清理转储文件");
    }

    // 4 页面文件（小内存转储需要至少 256MB）
    if (pagefileSize == 0)
        check("pagefile", "未检测到页面文件", "err", "没有页面文件时系统无法写入转储", false, "");
    else
        check("pagefile", "页面文件正常", "ok", std::to_string(pagefileSize / 1073741824ULL) + " GB", false, "");

    // 5 系统盘空间
    check("disk", "系统盘可用空间", freePct >= 15 ? "ok" : (freePct >= 8 ? "warn" : "err"),
          std::to_string((int)(freePct + 0.5)) + "% 可用", false, "");

    o << "]}";
    return o.str();
}

static std::string BsodFixJson(const std::string& action) {
    bool ok = true;
    std::string msg;

    if (action == "enable-dump") {
        bool a = RegWriteDword(HKEY_LOCAL_MACHINE, L"SYSTEM\\CurrentControlSet\\Control\\CrashControl", L"CrashDumpEnabled", 7);
        RegWriteDword(HKEY_LOCAL_MACHINE, L"SYSTEM\\CurrentControlSet\\Control\\CrashControl", L"AutoReboot", 1);
        RegWriteDword(HKEY_LOCAL_MACHINE, L"SYSTEM\\CurrentControlSet\\Control\\CrashControl", L"Overwrite", 1);
        ok = a;
        msg = a ? "已启用小内存转储并开启自动重启" : "写入失败，请确认以管理员运行";
    } else if (action == "clear-dumps") {
        auto dumps = ListMinidumps();
        int removed = 0;
        for (auto& d : dumps) {
            if (DeleteFileW((L"C:\\Windows\\Minidump\\" + d.name).c_str())) removed++;
        }
        RegWriteDword(HKEY_LOCAL_MACHINE, L"SYSTEM\\CurrentControlSet\\Control\\CrashControl", L"AutoReboot", 1);
        msg = "已清理 " + std::to_string(removed) + " 个转储文件并恢复自动重启";
    } else if (action == "quick") {
        RegWriteDword(HKEY_LOCAL_MACHINE, L"SYSTEM\\CurrentControlSet\\Control\\CrashControl", L"CrashDumpEnabled", 7);
        RegWriteDword(HKEY_LOCAL_MACHINE, L"SYSTEM\\CurrentControlSet\\Control\\CrashControl", L"AutoReboot", 1);
        RegWriteDword(HKEY_LOCAL_MACHINE, L"SYSTEM\\CurrentControlSet\\Control\\CrashControl", L"Overwrite", 1);
        // 关闭快速启动：它会让驱动在休眠镜像上“续命”，是部分蓝屏的诱因
        bool a = RegWriteDword(HKEY_LOCAL_MACHINE,
            L"SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Power", L"HiberbootEnabled", 0);
        ok = a;
        msg = a ? "已启用小内存转储、自动重启，并关闭快速启动" : "部分写入失败，请确认以管理员运行";
    } else if (action == "faststartup") {
        bool a = RegWriteDword(HKEY_LOCAL_MACHINE,
            L"SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Power", L"HiberbootEnabled", 0);
        ok = a;
        msg = a ? "已关闭快速启动（下次关机为完全关机）" : "写入失败，请确认以管理员运行";
    } else if (action == "sfc") {
        DWORD code = 0;
        std::string raw = RunCmd(L"sfc /scannow", &code);
        std::string out = FromAcp(raw);
        if (out.find("未找到任何完整性冲突") != std::string::npos ||
            out.find("did not find any integrity violations") != std::string::npos)
            msg = "系统文件完好，未发现完整性冲突";
        else if (out.find("成功修复") != std::string::npos ||
                 out.find("successfully repaired") != std::string::npos)
            msg = "发现并成功修复了损坏的系统文件";
        else if (out.find("无法修复") != std::string::npos ||
                 out.find("unable to fix") != std::string::npos) {
            ok = false;
            msg = "存在无法修复的系统文件损坏，建议运行组件存储修复（DISM）";
        } else
            msg = "扫描已完成（退出码 " + std::to_string(code) + "），未匹配到标准结果文本";
    } else if (action == "chkdsk") {
        DWORD code = 0;
        std::string raw = RunCmd(L"chkdsk C: /scan /perf", &code);
        std::string out = FromAcp(raw);
        if (out.find("没有问题") != std::string::npos || out.find("no problems") != std::string::npos)
            msg = "磁盘文件系统正常，未发现问题";
        else if (out.find("发现") != std::string::npos && out.find("问题") != std::string::npos) {
            ok = false;
            msg = "文件系统存在问题，建议在下次重启时执行 chkdsk /f 修复";
        } else
            msg = "磁盘扫描完成（退出码 " + std::to_string(code) + "）";
    } else {
        ok = false;
        msg = "未知操作";
    }

    std::ostringstream o;
    o << "{\"ok\":" << (ok ? "true" : "false")
      << ",\"action\":\"" << JsonEscape(action) << "\""
      << ",\"message\":\"" << JsonEscape(msg) << "\""
      << ",\"status\":" << BsodScanJson() << "}";
    return o.str();
}
// ---------- 端口扫描 / 连接监控 ----------
static bool TcpPortOpen(const std::string& ip, int port, int timeoutMs) {
    SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s == INVALID_SOCKET) return false;
    u_long nb = 1;
    ioctlsocket(s, FIONBIO, &nb);

    sockaddr_in sa{};
    sa.sin_family = AF_INET;
    sa.sin_port = htons((u_short)port);
    if (inet_pton(AF_INET, ip.c_str(), &sa.sin_addr) != 1) { closesocket(s); return false; }

    connect(s, (sockaddr*)&sa, sizeof(sa));
    fd_set wf, ef;
    FD_ZERO(&wf); FD_ZERO(&ef);
    FD_SET(s, &wf); FD_SET(s, &ef);
    timeval tv{};
    tv.tv_sec = timeoutMs / 1000;
    tv.tv_usec = (timeoutMs % 1000) * 1000;

    bool open = false;
    if (select(0, nullptr, &wf, &ef, &tv) > 0 && FD_ISSET(s, &wf)) {
        int err = 0;
        int len = sizeof(err);
        if (getsockopt(s, SOL_SOCKET, SO_ERROR, (char*)&err, &len) == 0 && err == 0) open = true;
    }
    closesocket(s);
    return open;
}

static std::vector<int> DefaultPortList(bool full) {
    static const int common[] = {
        21, 22, 23, 25, 53, 80, 110, 135, 139, 143, 443, 445, 465, 587,
        993, 995, 1080, 1433, 1521, 2049, 3128, 3306, 3389, 5432, 5900,
        6379, 7001, 8000, 8080, 8443, 8888, 9000, 9090, 9200, 27017
    };
    std::vector<int> v;
    if (full) { for (int p = 1; p <= 1024; p++) v.push_back(p); }
    else { for (int p : common) v.push_back(p); }
    return v;
}

// 目标支持单 IP 或 a.b.c.d/nn（最多 256 个地址）
static std::vector<std::string> ExpandTargets(const std::string& target, std::string* err) {
    std::vector<std::string> out;
    auto slash = target.find('/');
    if (slash == std::string::npos) { out.push_back(target); return out; }

    std::string base = target.substr(0, slash);
    int bits = std::atoi(target.substr(slash + 1).c_str());
    if (bits < 24) { *err = "只支持 /24 及以上（最多 256 个地址）"; return out; }

    in_addr a{};
    if (inet_pton(AF_INET, base.c_str(), &a) != 1) { *err = "IP 格式不正确"; return out; }
    unsigned long host = ntohl(a.S_un.S_addr);
    unsigned long mask = 0xFFFFFFFFUL << (32 - bits);
    unsigned long net = host & mask;
    unsigned long count = (1UL << (32 - bits));
    if (count > 256) count = 256;

    for (unsigned long i = 1; i + 1 < count; i++) {
        in_addr x{}; x.S_un.S_addr = htonl(net + i);
        char b[32]{}; inet_ntop(AF_INET, &x, b, sizeof(b));
        out.push_back(b);
    }
    return out;
}

static std::string PortScanJson(const std::string& target, bool full, int timeoutMs) {
    std::string err;
    auto hosts = ExpandTargets(target, &err);
    if (!err.empty()) return "{\"error\":\"" + JsonEscape(err) + "\"}";
    if (hosts.empty()) return "{\"error\":\"没有可扫描的地址\"}";
    auto ports = DefaultPortList(full);

    std::ostringstream o;
    o << "{\"target\":\"" << JsonEscape(target) << "\""
      << ",\"hosts\":" << hosts.size()
      << ",\"portsPerHost\":" << ports.size()
      << ",\"results\":[";

    bool firstHost = true;
    for (auto& ip : hosts) {
        std::vector<int> open;
        std::mutex mu;
        std::vector<std::thread> workers;
        size_t idx = 0;
        const int kThreads = 32;
        for (int t = 0; t < kThreads; t++) {
            workers.emplace_back([&]() {
                while (true) {
                    size_t i;
                    {
                        std::lock_guard<std::mutex> lk(mu);
                        if (idx >= ports.size()) return;
                        i = idx++;
                    }
                    if (TcpPortOpen(ip, ports[i], timeoutMs)) {
                        std::lock_guard<std::mutex> lk(mu);
                        open.push_back(ports[i]);
                    }
                }
            });
        }
        for (auto& w : workers) w.join();
        std::sort(open.begin(), open.end());

        if (!firstHost) o << ",";
        firstHost = false;
        o << "{\"ip\":\"" << ip << "\",\"open\":[";
        for (size_t i = 0; i < open.size(); i++) { if (i) o << ","; o << open[i]; }
        o << "]}";

        EmitProgress(0, 0, "已扫描 " + ip);
        if (g_progress) {
            std::cout << "PROGRESS|0|0|扫描 " << ip << " 完成，开放 " << open.size() << " 个端口" << std::endl;
            std::cout.flush();
        }
    }
    o << "]}";
    return o.str();
}

static std::string ProcNameOf(DWORD pid) {
    char buf[MAX_PATH * 2]{};
    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!h) return "";
    DWORD sz = sizeof(buf);
    std::string name;
    if (QueryFullProcessImageNameA(h, 0, buf, &sz)) {
        std::string full = buf;
        auto pos = full.find_last_of("\\/");
        name = (pos == std::string::npos) ? full : full.substr(pos + 1);
    }
    CloseHandle(h);
    return name;
}

// MIB_TCP_STATE：1 CLOSED / 2 LISTEN / 3 SYN_SENT / 4 SYN_RCVD / 5 ESTABLISHED
//                6 FIN_WAIT1 / 7 FIN_WAIT2 / 8 CLOSE_WAIT / 9 CLOSING / 10 LAST_ACK / 11 TIME_WAIT / 12 DELETE_TCB
static const char* TcpStateName(DWORD st) {
    switch (st) {
        case 1: return "CLOSED";
        case 2: return "LISTEN";
        case 3: return "SYN_SENT";
        case 4: return "SYN_RCVD";
        case 5: return "ESTABLISHED";
        case 6: return "FIN_WAIT1";
        case 7: return "FIN_WAIT2";
        case 8: return "CLOSE_WAIT";
        case 9: return "CLOSING";
        case 10: return "LAST_ACK";
        case 11: return "TIME_WAIT";
        case 12: return "DELETE_TCB";
        default: return "?";
    }
}

// 本机 TCP 连接（含进程名），等价于 netstat -ano 的可读版
static std::string ConnsJson() {
    std::ostringstream o;
    o << "{\"items\":[";
    DWORD size = 0;
    bool first = true;
    int count = 0;
    if (GetExtendedTcpTable(nullptr, &size, FALSE, AF_INET, TCP_TABLE_OWNER_PID_ALL, 0) == ERROR_INSUFFICIENT_BUFFER) {
        auto* t = (PMIB_TCPTABLE_OWNER_PID)malloc(size);
        if (t && GetExtendedTcpTable(t, &size, FALSE, AF_INET, TCP_TABLE_OWNER_PID_ALL, 0) == NO_ERROR) {
            std::map<DWORD, std::string> names;
            for (DWORD i = 0; i < t->dwNumEntries; i++) {
                auto& e = t->table[i];
                if (e.dwState != 5 && e.dwState != 3 && e.dwState != 4) continue;   // 只看已建立/握手中
                char lip[64]{}, rip[64]{};
                in_addr la{}; la.S_un.S_addr = e.dwLocalAddr;
                in_addr ra{}; ra.S_un.S_addr = e.dwRemoteAddr;
                inet_ntop(AF_INET, &la, lip, sizeof(lip));
                inet_ntop(AF_INET, &ra, rip, sizeof(rip));
                if (!names.count(e.dwOwningPid)) names[e.dwOwningPid] = ProcNameOf(e.dwOwningPid);
                if (!first) o << ",";
                first = false;
                count++;
                o << "{\"local\":\"" << lip << ":" << ntohs((u_short)e.dwLocalPort) << "\""
                  << ",\"remote\":\"" << rip << ":" << ntohs((u_short)e.dwRemotePort) << "\""
                  << ",\"state\":\"" << TcpStateName(e.dwState) << "\""
                  << ",\"pid\":" << e.dwOwningPid
                  << ",\"proc\":\"" << JsonEscape(names[e.dwOwningPid]) << "\"}";
                if (count >= 500) break;
            }
        }
        free(t);
    }
    o << "],\"count\":" << count << "}";
    return o.str();
}


// ---------- 暴露面体检（非入侵式） ----------
struct Finding {
    std::string id;
    std::string severity;   // high / medium / info
    std::string title;
    std::string detail;
    std::string advice;
};

// 读取服务横幅（用于判断版本泄露/协议明文），超时 800ms
static std::string GrabBanner(const std::string& ip, int port, int timeoutMs = 800) {
    SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s == INVALID_SOCKET) return "";
    DWORD tv = timeoutMs;
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, (char*)&tv, sizeof(tv));
    setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, (char*)&tv, sizeof(tv));

    sockaddr_in sa{};
    sa.sin_family = AF_INET;
    sa.sin_port = htons((u_short)port);
    if (inet_pton(AF_INET, ip.c_str(), &sa.sin_addr) != 1) { closesocket(s); return ""; }

    std::string banner;
    if (connect(s, (sockaddr*)&sa, sizeof(sa)) == 0) {
        if (port == 80 || port == 8080 || port == 8000) {
            std::string req = "HEAD / HTTP/1.0\r\nHost: " + ip + "\r\n\r\n";
            send(s, req.c_str(), (int)req.size(), 0);
        }
        char buf[512]{};
        int n = recv(s, buf, sizeof(buf) - 1, 0);
        if (n > 0) banner.assign(buf, n);
    }
    closesocket(s);
    return banner;
}

static std::string VulnScanJson(const std::string& ip) {
    std::vector<Finding> out;
    auto has = [&](int port) { return TcpPortOpen(ip, port, 500); };

    if (has(23))
        out.push_back({"telnet", "high", "Telnet 明文管理端口开放",
                       "23/tcp 可访问，Telnet 以明文传输账号密码",
                       "关闭 Telnet，改用 SSH(22) 或设备本地控制台"});

    if (has(21))
        out.push_back({"ftp", "medium", "FTP 服务开放",
                       "21/tcp 可访问，FTP 明文传输且常允许匿名登录",
                       "改用 SFTP/FTPS；若必须用 FTP，禁用匿名并限制来源 IP"});

    if (has(445))
        out.push_back({"smb", "high", "SMB 文件共享端口暴露",
                       "445/tcp 可访问，是勒索病毒横向传播的主要入口",
                       "在防火墙限制 445 只对本机/内网必要网段开放"});

    if (has(3389))
        out.push_back({"rdp", "medium", "远程桌面端口暴露",
                       "3389/tcp 可访问，暴力破解目标",
                       "启用网络级认证(NLA)，限制来源 IP，或改用 VPN 后访问"});

    if (has(5900))
        out.push_back({"vnc", "high", "VNC 远程桌面开放",
                       "5900/tcp 可访问，常见无密码或弱口令",
                       "设置强密码并仅允许本机访问，或关闭 VNC"});

    struct DbPort { int port; const char* name; const char* id; };
    static const DbPort dbs[] = {
        {3306, "MySQL", "mysql"}, {5432, "PostgreSQL", "postgres"},
        {6379, "Redis", "redis"}, {27017, "MongoDB", "mongo"},
        {9200, "Elasticsearch", "elastic"}, {1433, "SQL Server", "mssql"}
    };
    for (auto& d : dbs) {
        if (has(d.port)) {
            out.push_back({d.id, "high", std::string(d.name) + " 端口对外开放",
                           std::to_string(d.port) + "/tcp 可访问，数据库通常不应暴露到局域网",
                           "绑定 127.0.0.1 或加防火墙白名单，确认已设强密码"});
        }
    }

    if (has(9100))
        out.push_back({"printer", "info", "打印机 RAW 端口开放",
                       "9100/tcp 可访问，任何人都能直接发送打印任务",
                       "如非共享打印需要，在路由器上限制该端口"});

    // 版本信息泄露（HTTP Server 头）
    for (int p : {80, 8080, 8000}) {
        if (!has(p)) continue;
        std::string b = GrabBanner(ip, p);
        auto pos = b.find("Server:");
        if (pos != std::string::npos) {
            auto end = b.find("\r\n", pos);
            std::string sv = b.substr(pos + 7, end == std::string::npos ? std::string::npos : end - pos - 7);
            out.push_back({"http-banner", "info", "HTTP 服务暴露版本信息",
                           "端口 " + std::to_string(p) + " 返回 Server:" + sv,
                           "隐藏或统一 Server 头，减少指纹识别"});
        } else {
            out.push_back({"http-open", "info", "HTTP 管理界面开放",
                           "端口 " + std::to_string(p) + " 可访问",
                           "确认是否需要对外开放，建议限制来源 IP"});
        }
        break;
    }

    // 高分项统计
    int high = 0, medium = 0, info = 0;
    for (auto& f : out) {
        if (f.severity == "high") high++;
        else if (f.severity == "medium") medium++;
        else info++;
    }

    std::ostringstream o;
    o << "{\"ip\":\"" << JsonEscape(ip) << "\""
      << ",\"high\":" << high << ",\"medium\":" << medium << ",\"info\":" << info
      << ",\"score\":" << (high == 0 && medium == 0 ? 100 : (high > 0 ? 40 : 70))
      << ",\"findings\":[";
    for (size_t i = 0; i < out.size(); i++) {
        if (i) o << ",";
        o << "{\"id\":\"" << out[i].id << "\",\"severity\":\"" << out[i].severity
          << "\",\"title\":\"" << JsonEscape(out[i].title)
          << "\",\"detail\":\"" << JsonEscape(out[i].detail)
          << "\",\"advice\":\"" << JsonEscape(out[i].advice) << "\"}";
    }
    o << "]}";
    return o.str();
}

// 通用请求：支持任意方法 + Basic 认证（用于 WebDAV 上传）
static HttpResult HttpRequestEx(const std::wstring& url, const std::string& method,
                                const std::string* body, DWORD timeoutMs, bool keepBody,
                                const std::string& authHeader) {
    HttpResult r;
    URL_COMPONENTS uc{};
    uc.dwStructSize = sizeof(uc);
    wchar_t host[256]{}, path[2048]{};
    uc.lpszHostName = host; uc.dwHostNameLength = 255;
    uc.lpszUrlPath = path;  uc.dwUrlPathLength = 2047;
    if (!WinHttpCrackUrl(url.c_str(), 0, 0, &uc)) { r.status = 9001; return r; }

    HINTERNET hs = WinHttpOpen(L"SafeCenter/1.0", WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
                               WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (!hs) hs = WinHttpOpen(L"SafeCenter/1.0", WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
                              WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (!hs) { r.status = 9002; return r; }
    WinHttpSetTimeouts(hs, timeoutMs, timeoutMs, timeoutMs, timeoutMs);
    HINTERNET hc = WinHttpConnect(hs, host, uc.nPort, 0);
    if (!hc) { WinHttpCloseHandle(hs); r.status = 9003; return r; }

    std::wstring verb(method.begin(), method.end());
    DWORD flags = (uc.nScheme == INTERNET_SCHEME_HTTPS) ? WINHTTP_FLAG_SECURE : 0;
    HINTERNET hr = WinHttpOpenRequest(hc, verb.c_str(), path, nullptr,
                                      WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, flags);
    if (!hr) { WinHttpCloseHandle(hc); WinHttpCloseHandle(hs); r.status = 9004; return r; }

    std::wstring headers = L"Content-Type: application/octet-stream\r\n";
    if (!authHeader.empty()) headers += std::wstring(authHeader.begin(), authHeader.end()) + L"\r\n";

    DWORD bodyLen = body ? (DWORD)body->size() : 0;
    BOOL sent = WinHttpSendRequest(hr, headers.c_str(), (DWORD)-1L,
                                   body ? (LPVOID)body->data() : WINHTTP_NO_REQUEST_DATA,
                                   bodyLen, bodyLen, 0);
    auto t0 = GetTickCount64();
    if (!sent) { r.status = 9005; r.body = "err=" + std::to_string(GetLastError()) + " hdrLen=" + std::to_string((int)headers.size()); r.elapsedMs = (DWORD)(GetTickCount64() - t0); WinHttpCloseHandle(hr); WinHttpCloseHandle(hc); WinHttpCloseHandle(hs); return r; }
    if (WinHttpReceiveResponse(hr, nullptr)) {
        DWORD st = 0, sz = sizeof(st);
        WinHttpQueryHeaders(hr, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                            WINHTTP_HEADER_NAME_BY_INDEX, &st, &sz, WINHTTP_NO_HEADER_INDEX);
        r.status = st;
        std::vector<char> buf(32 * 1024);
        DWORD got = 0;
        while (WinHttpReadData(hr, buf.data(), (DWORD)buf.size(), &got) && got > 0) {
            r.bytes += got;
            if (keepBody && r.body.size() < 8192) r.body.append(buf.data(), got);
        }
        r.ok = (st >= 200 && st < 300);
    }
    r.elapsedMs = (DWORD)(GetTickCount64() - t0);
    WinHttpCloseHandle(hr); WinHttpCloseHandle(hc); WinHttpCloseHandle(hs);
    return r;
}
// ---------- 清单上传（WebDAV / HTTP PUT） ----------
static std::string Base64Encode(const std::string& in) {
    static const char* tbl = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    int val = 0, bits = -6;
    for (unsigned char c : in) {
        val = (val << 8) + c;
        bits += 8;
        while (bits >= 0) { out += tbl[(val >> bits) & 0x3F]; bits -= 6; }
    }
    if (bits > -6) out += tbl[((val << 8) >> (bits + 8)) & 0x3F];
    while (out.size() % 4) out += "=";
    return out;
}

static std::string UploadFileJson(const std::string& filePath, const std::string& url,
                                  const std::string& user, const std::string& pass) {
    std::string body;
    {
        std::ifstream f(ToWide(filePath), std::ios::binary);
        if (!f) return "{\"ok\":false,\"error\":\"读取文件失败\"}";
        std::ostringstream ss; ss << f.rdbuf(); body = ss.str();
    }

    std::string basic;
    if (!user.empty()) basic = "Basic " + Base64Encode(user + ":" + pass);

    long long sz = (long long)body.size();
    HttpResult r = HttpRequestEx(ToWide(url), "PUT", &body, 60000, false, basic);
    std::ostringstream o;
    o << "{\"ok\":" << (r.ok ? "true" : "false")
      << ",\"status\":" << r.status
      << ",\"bytes\":" << sz
      << ",\"elapsedMs\":" << r.elapsedMs;
    if (!r.ok) o << ",\"error\":\"上传失败，状态码 " << r.status << "\"";
    o << "}";
    return o.str();
}


// ---------- 安全检查清单 ----------
struct AuditItem {
    std::string id, name, status, detail, advice;
    bool manual = false;
};

static bool RegReadString(HKEY root, const wchar_t* sub, const wchar_t* name, std::wstring& out);

static bool ServiceRunning(const wchar_t* svc) {
    return SvcStateOf(svc) == SERVICE_RUNNING;
}

static std::string SecAuditJson() {
    std::vector<AuditItem> items;

    // 1 防火墙
    {
        DWORD std_ = 0, pub = 0;
        RegReadDword(HKEY_LOCAL_MACHINE,
            L"SYSTEM\\CurrentControlSet\\Services\\SharedAccess\\Parameters\\FirewallPolicy\\StandardProfile",
            L"EnableFirewall", std_);
        RegReadDword(HKEY_LOCAL_MACHINE,
            L"SYSTEM\\CurrentControlSet\\Services\\SharedAccess\\Parameters\\FirewallPolicy\\PublicProfile",
            L"EnableFirewall", pub);
        bool on = (std_ != 0) && (pub != 0);
        items.push_back({"firewall", "Windows 防火墙",
                         on ? "ok" : "err",
                         on ? "域/公用配置均开启" : "存在未开启的防火墙配置",
                         "开启所有配置文件的防火墙", false});
    }

    // 2 实时防护
    {
        bool on = ServiceRunning(L"WinDefend");
        items.push_back({"defender", "Defender 实时防护",
                         on ? "ok" : "warn",
                         on ? "实时保护运行中" : "实时保护未运行",
                         "开启实时保护，或确认已安装其他杀毒软件", false});
    }

    // 3 SMB1
    {
        DWORD start = 0;
        RegReadDword(HKEY_LOCAL_MACHINE, L"SYSTEM\\CurrentControlSet\\Services\\mrxsmb10", L"Start", start);
        bool disabled = (start == 4);
        items.push_back({"smb1", "SMBv1 协议",
                         disabled ? "ok" : "warn",
                         disabled ? "已禁用（推荐）" : "未禁用，容易被勒索病毒利用",
                         "在「启用或关闭 Windows 功能」中关闭 SMB 1.0", false});
    }

    // 4 远程桌面
    {
        DWORD deny = 1;
        RegReadDword(HKEY_LOCAL_MACHINE,
            L"SYSTEM\\CurrentControlSet\\Control\\Terminal Server", L"fDenyTSConnections", deny);
        bool off = (deny != 0);
        items.push_back({"rdp", "远程桌面服务",
                         off ? "ok" : "warn",
                         off ? "已关闭" : "已开启，会暴露 3389 端口",
                         "如不需要远程桌面，在系统设置中关闭", false});
    }

    // 5 来宾账户
    {
        bool disabled = true;
        DWORD code = 0;
        std::string raw = RunCmd(L"net user Guest", &code);
        std::string txt = FromAcp(raw);
        // 中文系统 / 英文系统都要能判断
        // 按行取值：找到标签行，再看同一行末尾是 No/是(Y) 还是 Yes/否
        size_t lp = txt.find("Account active");
        if (lp == std::string::npos) lp = txt.find("帐户启用");
        if (lp == std::string::npos) lp = txt.find("账户启用");
        if (lp != std::string::npos) {
            size_t le = txt.find('\n', lp);
            std::string line = txt.substr(lp, (le == std::string::npos ? txt.size() : le) - lp);
            disabled = (line.find("No") != std::string::npos) || (line.find("否") != std::string::npos);
        }
        items.push_back({"guest", "来宾账户 Guest",
                         disabled ? "ok" : "err",
                         disabled ? "已禁用" : "处于启用状态",
                         "在「本地用户和组」中禁用 Guest", false});
    }

    // 6 自动登录
    {
        std::wstring v;
        RegReadString(HKEY_LOCAL_MACHINE, L"SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon",
                      L"AutoAdminLogon", v);
        bool off = !(v == L"1");
        items.push_back({"autologon", "自动登录",
                         off ? "ok" : "warn",
                         off ? "未开启" : "已开启，任何人开机即可进入系统",
                         "关闭自动登录（netplwiz）", false});
    }

    // 7 UPnP / SSDP
    {
        bool running = ServiceRunning(L"SSDPSRV");
        items.push_back({"upnp", "UPnP 设备发现",
                         running ? "warn" : "ok",
                         running ? "SSDP 服务运行中，会让路由器自动开端口" : "未运行",
                         "不需要投屏/发现功能时，关闭 SSDP Discovery 服务", false});
    }

    // 8 Telnet 服务
    {
        bool running = ServiceRunning(L"TlntSvr");
        items.push_back({"telnet-svc", "Telnet 服务",
                         running ? "err" : "ok",
                         running ? "Telnet 服务运行中（明文协议）" : "未安装或未运行",
                         "卸载 Telnet 服务端，改用 SSH", false});
    }

    // 9 本机高危端口
    {
        struct P { int port; const char* label; };
        static const P risky[] = {{445, "SMB"}, {3389, "RDP"}, {23, "Telnet"}, {21, "FTP"}};
        std::string open;
        int n = 0;
        for (auto& p : risky) {
            if (TcpPortOpen("127.0.0.1", p.port, 300)) {
                if (n++) open += ", ";
                open += std::to_string(p.port) + "(" + p.label + ")";
            }
        }
        items.push_back({"ports", "本机高危端口",
                         n == 0 ? "ok" : "warn",
                         n == 0 ? "445/3389/23/21 均未监听" : ("正在监听: " + open),
                         "不需要时关闭对应服务，或在防火墙限制来源", false});
    }

    // 10 密码策略
    {
        DWORD code = 0;
        std::string raw = RunCmd(L"net accounts", &code);
        std::string txt = FromAcp(raw);
        int minLen = -1;
        size_t p = std::string::npos;
        for (const char* key : {"密码长度最小值", "最小密码长度", "密码长度", "Minimum password length"}) {
            p = txt.find(key);
            if (p != std::string::npos) break;
        }
        if (p != std::string::npos) {
            size_t le = txt.find('\n', p);
            std::string line = txt.substr(p, (le == std::string::npos ? txt.size() : le) - p);
            // 取该行最后一个数字（标签里可能带数字）
            for (size_t i = line.size(); i > 0; i--) {
                if (isdigit((unsigned char)line[i - 1])) {
                    size_t j = i;
                    while (j > 0 && isdigit((unsigned char)line[j - 1])) j--;
                    minLen = std::atoi(line.c_str() + j);
                    break;
                }
            }
        }
        items.push_back({"pwd-policy", "密码策略",
                         (minLen < 0) ? "info" : (minLen >= 8 ? "ok" : "warn"),
                         (minLen < 0) ? "未能读取" : ("最小长度 " + std::to_string(minLen) + " 位"),
                         "建议最小长度 ≥ 8，并启用复杂度要求", false});
    }

    // 11-16 手动项（无法从本机探测）
    items.push_back({"router-pwd", "路由器管理密码已修改", "manual", "出厂密码是路由器被控的头号原因", "登录路由器后台，改为强密码", true});
    items.push_back({"router-wan", "路由器 WAN 侧远程管理已关闭", "manual", "公网能访问管理页等于把大门挂在网上", "路由器设置里关闭「远程管理 / 云管理」", true});
    items.push_back({"router-upnp", "路由器 UPnP 已关闭（如不需要）", "manual", "UPnP 会被程序自动开端口，穿透防火墙", "路由器设置里关闭 UPnP", true});
    items.push_back({"portmap", "已清理不用的端口映射", "manual", "多年累积的映射规则常被遗忘", "检查虚拟服务器/端口转发列表，删除不用的", true});
    items.push_back({"unique-pwd", "重要账户使用独立强密码", "manual", "同一密码泄露会连带所有账号", "邮箱/网盘/银行使用互不相同的密码，建议用密码管理器", true});
    items.push_back({"encrypt", "重要数据已加密（BitLocker/设备加密）", "manual", "设备丢失时防止数据被直接读走", "设置 → 隐私和安全性 → 设备加密", true});

    int autoTotal = 0, autoOk = 0, manualTotal = 0;
    for (auto& it : items) {
        if (it.manual) { manualTotal++; continue; }
        autoTotal++;
        if (it.status == "ok") autoOk++;
    }

    std::ostringstream o;
    o << "{\"autoTotal\":" << autoTotal << ",\"autoOk\":" << autoOk
      << ",\"manualTotal\":" << manualTotal
      << ",\"score\":" << (autoTotal ? (autoOk * 100 / autoTotal) : 100)
      << ",\"items\":[";
    for (size_t i = 0; i < items.size(); i++) {
        auto& it = items[i];
        if (i) o << ",";
        o << "{\"id\":\"" << it.id << "\""
          << ",\"name\":\"" << JsonEscape(it.name) << "\""
          << ",\"status\":\"" << it.status << "\""
          << ",\"detail\":\"" << JsonEscape(it.detail) << "\""
          << ",\"advice\":\"" << JsonEscape(it.advice) << "\""
          << ",\"manual\":" << (it.manual ? "true" : "false") << "}";
    }
    o << "]}";
    return o.str();
}


// ---------- 一键加固 ----------
static std::string HardenJson(const std::string& action) {
    bool ok = false, reboot = false;
    std::string msg;

    if (action == "smb1") {
        // 直接把 mrxsmb10 驱动置为禁用，重启后不加载
        ok = RegWriteDword(HKEY_LOCAL_MACHINE,
                           L"SYSTEM\\CurrentControlSet\\Services\\mrxsmb10", L"Start", 4);
        reboot = true;
        msg = ok ? "已禁用 SMBv1 驱动，重启后生效" : "写入失败，请以管理员运行";
    } else if (action == "upnp") {
        DWORD c1 = 0, c2 = 0;
        std::string a = RunCmd(L"sc config SSDPSRV start= disabled", &c1);
        std::string b = RunCmd(L"sc stop SSDPSRV", &c2);
        ok = (c1 == 0);
        bool stopped = (c2 == 0);
        msg = ok ? (stopped ? "已停用并禁用 UPnP/SSDP 服务" : "已设为禁用，当前实例未能停止（可能已停止）")
                 : ("设置失败: " + FromAcp(a).substr(0, 60));
    } else if (action == "smbport") {
        DWORD c0 = 0, c1 = 0;
        RunCmd(L"netsh advfirewall firewall delete rule name=\"SafeCenter-Block-SMB445\"", &c0);
        std::string o = RunCmd(L"netsh advfirewall firewall add rule name=\"SafeCenter-Block-SMB445\" dir=in action=block protocol=TCP localport=445 profile=public", &c1);
        ok = (c1 == 0);
        msg = ok ? "已添加防火墙规则：仅在「公用网络」下阻止 TCP 445（局域网共享不受影响）" : ("添加规则失败: " + FromAcp(o).substr(0, 60));
    } else if (action == "pwd") {
        DWORD c = 0;
        std::string o = RunCmd(L"net accounts /minpwlen:8", &c);
        ok = (c == 0);
        msg = ok ? "密码最小长度已设为 8 位" : ("设置失败: " + FromAcp(o).substr(0, 60));
    } else if (action == "revert-smbport") {
        DWORD c = 0;
        RunCmd(L"netsh advfirewall firewall delete rule name=\"SafeCenter-Block-SMB445\"", &c);
        ok = (c == 0);
        msg = ok ? "已删除 TCP 445 阻断规则" : "删除失败（规则可能不存在）";
    } else {
        msg = "未知加固项";
    }

    std::ostringstream o;
    o << "{\"ok\":" << (ok ? "true" : "false")
      << ",\"action\":\"" << JsonEscape(action) << "\""
      << ",\"message\":\"" << JsonEscape(msg) << "\""
      << ",\"needsReboot\":" << (reboot ? "true" : "false") << "}";
    return o.str();
}



static std::string HardenAllJson() {
    std::ostringstream o;
    o << "{\"ok\":true,\"results\":[";
    bool first = true, anyReboot = false;
    auto add = [&](const std::string& id, bool ok, const std::string& msg, bool reboot) {
        if (!first) o << ",";
        first = false;
        o << "{\"action\":\"" << JsonEscape(id) << "\",\"ok\":" << (ok ? "true" : "false")
          << ",\"message\":\"" << JsonEscape(msg) << "\""
          << ",\"needsReboot\":" << (reboot ? "true" : "false") << "}";
        if (reboot) anyReboot = true;
    };

    bool s1 = RegWriteDword(HKEY_LOCAL_MACHINE,
                            L"SYSTEM\\CurrentControlSet\\Services\\mrxsmb10", L"Start", 4);
    add("smb1", s1, s1 ? "已禁用 SMBv1（重启后生效）" : "写入失败", true);

    DWORD c1 = 0, c2 = 0;
    RunCmd(L"sc config SSDPSRV start= disabled", &c1);
    RunCmd(L"sc stop SSDPSRV", &c2);
    add("upnp", c1 == 0, c1 == 0 ? "已禁用并停止 UPnP/SSDP 服务" : "设置失败", false);

    DWORD c0 = 0, c3 = 0;
    RunCmd(L"netsh advfirewall firewall delete rule name=\"SafeCenter-Block-SMB445\"", &c0);
    RunCmd(L"netsh advfirewall firewall add rule name=\"SafeCenter-Block-SMB445\" dir=in action=block protocol=TCP localport=445 profile=public", &c3);
    add("smbport", c3 == 0, c3 == 0 ? "已添加防火墙规则：仅在公用网络下阻断 TCP 445（局域网共享不受影响）" : "添加规则失败", false);

    DWORD c4 = 0;
    RunCmd(L"net accounts /minpwlen:8", &c4);
    add("pwd", c4 == 0, c4 == 0 ? "密码最小长度已设为 8 位" : "设置失败", false);

    o << "],\"needsReboot\":" << (anyReboot ? "true" : "false") << "}";
    return o.str();
}
// ================= 进程管理 / 服务管理 =================
// 约定：只读不需要管理员；写操作由前端走 UAC；关键进程与禁停服务在这里直接拒绝（双保险）。
#pragma comment(lib, "psapi.lib")
#pragma comment(lib, "shlwapi.lib")
#include <sddl.h>
#include <shlwapi.h>

static ULONGLONG FtToU64(const FILETIME& ft) {
    return ((ULONGLONG)ft.dwHighDateTime << 32) | ft.dwLowDateTime;
}

static std::string FileTimeToLocalText(const FILETIME& ft) {
    SYSTEMTIME st{}, lst{};
    if (!FileTimeToSystemTime(&ft, &st)) return "";
    if (!SystemTimeToTzSpecificLocalTime(nullptr, &st, &lst)) lst = st;
    char b[40]{};
    sprintf_s(b, "%04d-%02d-%02d %02d:%02d:%02d",
              lst.wYear, lst.wMonth, lst.wDay, lst.wHour, lst.wMinute, lst.wSecond);
    return b;
}

static std::string ToLowerAscii(const std::string& s) {
    std::string o = s;
    for (auto& c : o) c = (char)tolower((unsigned char)c);
    return o;
}

static std::string PathBaseName(const std::string& path) {
    size_t p = path.find_last_of("\\/");
    return (p == std::string::npos) ? path : path.substr(p + 1);
}

// 关键进程：结束它们会导致蓝屏、强制重启或安全软件失效
static bool IsProtectedProcName(const std::string& lower) {
    static const char* names[] = {
        "system", "system idle process", "idle", "registry", "memory compression",
        "secure system", "smss.exe", "csrss.exe", "wininit.exe", "winlogon.exe",
        "services.exe", "lsass.exe", "lsaiso.exe", "dwm.exe", "msmpeng.exe",
        "mssense.exe", "securityhealthservice.exe", "sgrmbroker.exe"
    };
    for (auto* n : names) if (lower == n) return true;
    return false;
}

static std::string ProcUserName(HANDLE h, std::map<std::wstring, std::string>* cache) {
    HANDLE tok = nullptr;
    if (!OpenProcessToken(h, TOKEN_QUERY, &tok)) return "";
    DWORD sz = 0;
    GetTokenInformation(tok, TokenUser, nullptr, 0, &sz);
    std::string out;
    if (sz > 0) {
        std::vector<BYTE> buf(sz);
        if (GetTokenInformation(tok, TokenUser, buf.data(), sz, &sz)) {
            auto* tu = (TOKEN_USER*)buf.data();
            LPWSTR sidStr = nullptr;
            std::wstring key;
            if (ConvertSidToStringSidW(tu->User.Sid, &sidStr) && sidStr) {
                key = sidStr;
                LocalFree(sidStr);
            }
            if (!key.empty() && cache) {
                auto it = cache->find(key);
                if (it != cache->end()) { CloseHandle(tok); return it->second; }
            }
            wchar_t name[256]{};
            wchar_t dom[256]{};
            DWORD nl = 256, dl = 256;
            SID_NAME_USE use{};
            if (LookupAccountSidW(nullptr, tu->User.Sid, name, &nl, dom, &dl, &use)) {
                std::wstring full = dom;
                full += L"\\";
                full += name;
                out = ToUtf8(full);
            }
            if (!key.empty() && cache) (*cache)[key] = out;
        }
    }
    CloseHandle(tok);
    return out;
}

struct ProcRow {
    DWORD pid = 0, ppid = 0, session = 0, threads = 0;
    ULONGLONG memKB = 0;
    double cpu = 0.0;
    std::string name, path, user, start;
    bool denied = false, prot = false;
};

// 采样一次所有进程的 CPU 累计时间（100ns）
static std::map<DWORD, ULONGLONG> SampleProcCpu() {
    std::map<DWORD, ULONGLONG> m;
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return m;
    PROCESSENTRY32W pe{};
    pe.dwSize = sizeof(pe);
    if (Process32FirstW(snap, &pe)) {
        do {
            HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pe.th32ProcessID);
            if (!h) continue;
            FILETIME c, e, k, u;
            if (GetProcessTimes(h, &c, &e, &k, &u)) m[pe.th32ProcessID] = FtToU64(k) + FtToU64(u);
            CloseHandle(h);
        } while (Process32NextW(snap, &pe));
    }
    CloseHandle(snap);
    return m;
}

// ? NtQuerySystemInformation(SystemProcessInformation) ????????????/CPU/???,
// ?????????????,???? SYSTEM ?????(OpenProcess ??????)?
// ??????? WorkingSetSize ??,????????,?????
#include <winternl.h>

struct SysProcEntry {
    ULONG NextEntryOffset;
    ULONG NumberOfThreads;
    LARGE_INTEGER Reserved1[3];
    LARGE_INTEGER CreateTime;
    LARGE_INTEGER UserTime;
    LARGE_INTEGER KernelTime;
    UNICODE_STRING ImageName;
    LONG BasePriority;
    HANDLE UniqueProcessId;
    HANDLE InheritedFromUniqueProcessId;
    ULONG HandleCount;
    ULONG SessionId;
    ULONG_PTR UniqueProcessKey;
    SIZE_T PeakVirtualSize;
    SIZE_T VirtualSize;
    ULONG PageFaultCount;
    SIZE_T PeakWorkingSetSize;
    SIZE_T WorkingSetSize;
};

struct ProcSnap {
    ULONGLONG memKB = 0;
    ULONGLONG cpu100ns = 0;
    DWORD threads = 0;
    DWORD session = 0;
    DWORD ppid = 0;
    FILETIME create{};
};

static std::map<DWORD, ProcSnap> QueryProcSnapshot() {
    static LONG(WINAPI * fnNtQuery)(ULONG, PVOID, ULONG, PULONG) = nullptr;
    static bool resolved = false;
    if (!resolved) {
        resolved = true;
        HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
        if (ntdll) fnNtQuery = (LONG(WINAPI*)(ULONG, PVOID, ULONG, PULONG))GetProcAddress(ntdll, "NtQuerySystemInformation");
    }
    std::map<DWORD, ProcSnap> out;
    if (!fnNtQuery) return out;

    std::vector<BYTE> buf(1 << 20);
    bool ok = false;
    for (int attempt = 0; attempt < 6 && !ok; attempt++) {
        ULONG need = 0;
        LONG st = fnNtQuery(5 /* SystemProcessInformation */, buf.data(), (ULONG)buf.size(), &need);
        if (st == 0) ok = true;
        else if ((ULONG)st == 0xC0000004u || (ULONG)st == 0x80000005u) buf.resize((size_t)need + 128 * 1024);
        else break;
    }
    if (!ok) return out;

    BYTE* p = buf.data();
    for (;;) {
        auto* e = (SysProcEntry*)p;
        ProcSnap s;
        s.memKB = (ULONGLONG)e->WorkingSetSize / 1024;
        s.cpu100ns = (ULONGLONG)e->UserTime.QuadPart + (ULONGLONG)e->KernelTime.QuadPart;
        s.threads = e->NumberOfThreads;
        s.session = e->SessionId;
        s.ppid = (DWORD)(ULONG_PTR)e->InheritedFromUniqueProcessId;
        s.create.dwLowDateTime = e->CreateTime.LowPart;
        s.create.dwHighDateTime = (DWORD)e->CreateTime.HighPart;
        DWORD pid = (DWORD)(ULONG_PTR)e->UniqueProcessId;
        if (pid != 0 || !out.count(0)) out[pid] = s;
        if (!e->NextEntryOffset) break;
        p += e->NextEntryOffset;
    }
    return out;
}
static std::string ProcListJson() {
    DWORD t0 = GetTickCount();
    auto snap1 = QueryProcSnapshot();
    Sleep(400);
    auto snap2 = QueryProcSnapshot();
    DWORD elapsed = GetTickCount() - t0;
    if (elapsed < 100) elapsed = 100;

    SYSTEM_INFO si{};
    GetSystemInfo(&si);
    DWORD cores = si.dwNumberOfProcessors ? si.dwNumberOfProcessors : 1;

    std::vector<ProcRow> rows;
    std::map<std::wstring, std::string> userCache;
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return "{\"error\":\"SNAPSHOT_FAILED\"}";

    PROCESSENTRY32W pe{};
    pe.dwSize = sizeof(pe);
    if (Process32FirstW(snap, &pe)) {
        do {
            ProcRow r;
            r.pid = pe.th32ProcessID;
            r.ppid = pe.th32ParentProcessID;
            r.threads = pe.cntThreads;
            r.name = ToUtf8(pe.szExeFile);

            auto s1 = snap1.find(r.pid);
            auto s2 = snap2.find(r.pid);
            if (s2 != snap2.end()) {
                r.memKB = s2->second.memKB;
                r.session = s2->second.session;
                r.threads = s2->second.threads ? s2->second.threads : r.threads;
                r.start = FileTimeToLocalText(s2->second.create);
            }
            if (s1 != snap1.end() && s2 != snap2.end() && s2->second.cpu100ns >= s1->second.cpu100ns) {
                double delta = (double)(s2->second.cpu100ns - s1->second.cpu100ns);
                r.cpu = delta / ((double)elapsed * 10000.0) / (double)cores * 100.0;
                if (r.cpu > 100.0) r.cpu = 100.0;
                if (r.cpu < 0.05) r.cpu = 0.0;
            }

            // ????????? OpenProcess(?????????????,???)
            HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, r.pid);
            if (!h) {
                r.denied = true;
            } else {
                wchar_t path[MAX_PATH * 2]{};
                DWORD psz = (DWORD)(sizeof(path) / sizeof(wchar_t));
                if (QueryFullProcessImageNameW(h, 0, path, &psz)) r.path = ToUtf8(std::wstring(path, psz));
                r.user = ProcUserName(h, &userCache);
                CloseHandle(h);
            }

            std::string lower = ToLowerAscii(r.name);
            r.prot = (r.pid <= 4) || IsProtectedProcName(lower) ||
                     (r.pid == GetCurrentProcessId());
            rows.push_back(r);
        } while (Process32NextW(snap, &pe));
    }
    CloseHandle(snap);

    std::sort(rows.begin(), rows.end(), [](const ProcRow& a, const ProcRow& b) {
        if (a.memKB != b.memKB) return a.memKB > b.memKB;
        return a.pid < b.pid;
    });

    std::ostringstream o;
    o << "{\"elevated\":" << (IsElevated() ? "true" : "false")
      << ",\"cores\":" << cores
      << ",\"sampledMs\":" << elapsed
      << ",\"total\":" << rows.size()
      << ",\"items\":[";
    bool first = true;
    for (auto& r : rows) {
        if (!first) o << ",";
        first = false;
        o << "{\"pid\":" << r.pid
          << ",\"ppid\":" << r.ppid
          << ",\"name\":\"" << JsonEscape(r.name) << "\""
          << ",\"path\":\"" << JsonEscape(r.path) << "\""
          << ",\"user\":\"" << JsonEscape(r.user) << "\""
          << ",\"session\":" << r.session
          << ",\"threads\":" << r.threads
          << ",\"memKB\":" << r.memKB
          << ",\"cpu\":" << ((int)(r.cpu * 10)) / 10.0
          << ",\"start\":\"" << JsonEscape(r.start) << "\""
          << ",\"protected\":" << (r.prot ? "true" : "false")
          << ",\"denied\":" << (r.denied ? "true" : "false")
          << "}";
    }
    o << "]}";
    return o.str();
}

static std::string ProcKillJson(DWORD pid) {
    auto fail = [&](const char* code, const std::string& detail) {
        std::ostringstream o;
        o << "{\"ok\":false,\"pid\":" << pid
          << ",\"error\":\"" << code << "\""
          << ",\"detail\":\"" << JsonEscape(detail) << "\"}";
        return o.str();
    };

    if (pid == 0 || pid == 4) return fail("PROTECTED", "系统关键进程，已拒绝");
    if (pid == GetCurrentProcessId()) return fail("PROTECTED", "不能结束本程序自身");

    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE, FALSE, pid);
    if (!h) {
        DWORD e = GetLastError();
        if (e == ERROR_ACCESS_DENIED && !IsElevated()) return fail("NEED_ADMIN", "需要管理员权限");
        if (e == ERROR_INVALID_PARAMETER) return fail("GONE", "进程已退出");
        return fail(e == ERROR_ACCESS_DENIED ? "ACCESS_DENIED" : "OPEN_FAILED", WinErrText(e));
    }

    std::string name;
    wchar_t path[MAX_PATH * 2]{};
    DWORD psz = (DWORD)(sizeof(path) / sizeof(wchar_t));
    if (QueryFullProcessImageNameW(h, 0, path, &psz)) name = PathBaseName(ToUtf8(std::wstring(path, psz)));

    BOOL crit = FALSE;
    if (IsProcessCritical(h, &crit) && crit) {
        CloseHandle(h);
        return fail("PROTECTED", "系统关键进程，已拒绝");
    }
    if (IsProtectedProcName(ToLowerAscii(name))) {
        CloseHandle(h);
        return fail("PROTECTED", "受保护进程，已拒绝");
    }

    BOOL ok = TerminateProcess(h, 1);
    DWORD e = ok ? 0 : GetLastError();
    if (ok) WaitForSingleObject(h, 2000);
    CloseHandle(h);

    if (!ok) {
        if (e == ERROR_ACCESS_DENIED && !IsElevated()) return fail("NEED_ADMIN", "需要管理员权限");
        return fail("KILL_FAILED", WinErrText(e));
    }
    std::ostringstream o;
    o << "{\"ok\":true,\"pid\":" << pid << ",\"name\":\"" << JsonEscape(name) << "\",\"error\":\"\"}";
    return o.str();
}

// ---------- 服务管理 ----------

// ??????/?????????("@%SystemRoot%\system32\xxx.dll,-101"),
// ??????????,??? SHLoadIndirectString ?????????
static std::string ResolveIndirectString(const std::string& s) {
    if (s.empty() || s[0] != '@') return s;
    std::wstring w = ToWide(s);
    wchar_t buf[512]{};
    if (SUCCEEDED(SHLoadIndirectString(w.c_str(), buf, 512, nullptr)) && buf[0])
        return ToUtf8(buf);
    return "";
}
struct SvcRow {
    std::string name, display, desc;
    DWORD stateCode = 0, startCode = 0, typeCode = 0, pid = 0;
    bool delayed = false, canStop = false, canPause = false, prot = false;
};

static bool IsProtectedSvc(const std::string& name) {
    static const char* prot[] = {
        "RpcSs", "DcomLaunch", "PlugPlay", "Power", "ProfSvc", "gpsvc",
        "SamSs", "KeyIso", "EventLog", "Schedule", "BrokerInfrastructure",
        "TrustedInstaller", "WinDefend", "WdFilter", "LdMFilter", "SecurityHealthService"
    };
    for (auto* p : prot) if (name == p) return true;
    return false;
}

static std::string SvcStateText(DWORD st) {
    switch (st) {
        case SERVICE_STOPPED: return "stopped";
        case SERVICE_START_PENDING: return "start-pending";
        case SERVICE_STOP_PENDING: return "stop-pending";
        case SERVICE_RUNNING: return "running";
        case SERVICE_CONTINUE_PENDING: return "continue-pending";
        case SERVICE_PAUSE_PENDING: return "pause-pending";
        case SERVICE_PAUSED: return "paused";
        default: return "unknown";
    }
}

static std::string SvcStartText(DWORD st, bool delayed) {
    switch (st) {
        case SERVICE_BOOT_START: return "boot";
        case SERVICE_SYSTEM_START: return "system";
        case SERVICE_AUTO_START: return delayed ? "auto-delayed" : "auto";
        case SERVICE_DEMAND_START: return "demand";
        case SERVICE_DISABLED: return "disabled";
        default: return "unknown";
    }
}

static std::string SvcTypeText(DWORD t) {
    if (t & SERVICE_KERNEL_DRIVER) return "kernel-driver";
    if (t & SERVICE_FILE_SYSTEM_DRIVER) return "fs-driver";
    if ((t & 0xF0) == SERVICE_WIN32_OWN_PROCESS) return "win32-own";
    if ((t & 0xF0) == SERVICE_WIN32_SHARE_PROCESS) return "win32-share";
    return "other";
}

static DWORD WaitSvcStateOf(SC_HANDLE svc, DWORD want, int timeoutMs) {
    DWORD start = GetTickCount();
    DWORD last = 0;
    for (;;) {
        SERVICE_STATUS_PROCESS sp{};
        DWORD need = 0;
        if (!QueryServiceStatusEx(svc, SC_STATUS_PROCESS_INFO, (LPBYTE)&sp, sizeof(sp), &need)) return last;
        last = sp.dwCurrentState;
        if (last == want) return last;
        if (last == SERVICE_STOPPED && want == SERVICE_RUNNING && GetTickCount() - start > 800) return last;
        if (GetTickCount() - start >= (DWORD)timeoutMs) return last;
        Sleep(150);
    }
}

static std::string SvcListJson() {
    SC_HANDLE scm = OpenSCManagerW(nullptr, nullptr, SC_MANAGER_ENUMERATE_SERVICE);
    if (!scm) {
        return "{\"error\":\"SCM_FAILED\",\"detail\":\"" + JsonEscape(WinErrText()) + "\"}";
    }

    std::vector<SvcRow> rows;
    // 缓冲区不能太大：超过 ~256KB 时 RPC 会返回 1783（stub 数据错）。用 128KB + resume 分批。
    std::vector<BYTE> buf(128 * 1024);
    bool enumOk = false;
    std::string enumErr;
    DWORD resume = 0;

    for (int guard = 0; guard < 64; guard++) {
        DWORD need = 0, returned = 0;
        BOOL ok = EnumServicesStatusExW(scm, SC_ENUM_PROCESS_INFO,
                                        SERVICE_WIN32 | SERVICE_DRIVER, SERVICE_STATE_ALL,
                                        buf.data(), (DWORD)buf.size(), &need, &returned, &resume, nullptr);
        DWORD e = ok ? 0 : GetLastError();
        if (!ok && e != ERROR_MORE_DATA) { enumErr = WinErrText(e); break; }

        auto* arr = (ENUM_SERVICE_STATUS_PROCESSW*)buf.data();
        for (DWORD i = 0; i < returned; i++) {
            SvcRow r;
            r.name = arr[i].lpServiceName ? ToUtf8(arr[i].lpServiceName) : "";
            r.display = arr[i].lpDisplayName ? ToUtf8(arr[i].lpDisplayName) : "";
            r.stateCode = arr[i].ServiceStatusProcess.dwCurrentState;
            r.typeCode = arr[i].ServiceStatusProcess.dwServiceType;
            r.pid = arr[i].ServiceStatusProcess.dwProcessId;
            r.canStop = (arr[i].ServiceStatusProcess.dwControlsAccepted & SERVICE_ACCEPT_STOP) != 0;
            r.canPause = (arr[i].ServiceStatusProcess.dwControlsAccepted & SERVICE_ACCEPT_PAUSE_CONTINUE) != 0;
            r.prot = IsProtectedSvc(r.name);
            rows.push_back(r);
        }
        if (ok) { enumOk = true; break; }
    }

    if (!enumOk) {
        CloseServiceHandle(scm);
        return "{\"error\":\"ENUM_FAILED\",\"detail\":\"" + JsonEscape(enumErr) + "\"}";
    }

    // 逐个取启动类型 / 延迟标志 / 描述（731 个服务约 1 秒）
    // 注意：SCM 的 RPC 对缓冲区有上限，给超过 ~8KB 会返回 1783（stub 数据错），
    // 所以 QueryServiceConfig 只能用「先问大小，再按需分配，且不超过 8KB」的方式。
    for (auto& r : rows) {
        std::wstring wname = ToWide(r.name);
        SC_HANDLE s = OpenServiceW(scm, wname.c_str(), SERVICE_QUERY_CONFIG);
        if (!s) continue;

        std::vector<BYTE> cfg(1024);
        DWORD needCfg = 0;
        auto* qc = (LPQUERY_SERVICE_CONFIGW)cfg.data();
        if (!QueryServiceConfigW(s, qc, (DWORD)cfg.size(), &needCfg)) {
            if (GetLastError() == ERROR_INSUFFICIENT_BUFFER && needCfg > cfg.size()) {
                if (needCfg > 8192) needCfg = 8192;
                cfg.resize(needCfg);
                qc = (LPQUERY_SERVICE_CONFIGW)cfg.data();
                if (!QueryServiceConfigW(s, qc, (DWORD)cfg.size(), &needCfg)) qc = nullptr;
            } else {
                qc = nullptr;
            }
        }
        if (qc) r.startCode = qc->dwStartType;

        SERVICE_DELAYED_AUTO_START_INFO di{};
        DWORD dn = sizeof(di);
        if (QueryServiceConfig2W(s, SERVICE_CONFIG_DELAYED_AUTO_START_INFO, (LPBYTE)&di, sizeof(di), &dn))
            r.delayed = di.fDelayedAutostart != FALSE;

        // 描述：缓冲区头部是一个指向字符串的指针（实测指向 buf+8），
        // 直接把缓冲区当字符串读会得到乱码，这里两种布局都兼容。
        std::vector<BYTE> db(4096);
        DWORD got = 0;
        if (QueryServiceConfig2W(s, SERVICE_CONFIG_DESCRIPTION, db.data(), (DWORD)db.size(), &got) &&
            got >= sizeof(wchar_t)) {
            BYTE* base = db.data();
            BYTE* end = base + db.size();
            uintptr_t ptr = *(uintptr_t*)base;
            const wchar_t* str = nullptr;
            if (ptr >= (uintptr_t)base + sizeof(uintptr_t) && ptr + sizeof(wchar_t) <= (uintptr_t)end)
                str = (const wchar_t*)ptr;
            else
                str = (const wchar_t*)base;
            size_t maxChars = (size_t)((end - (const BYTE*)str) / sizeof(wchar_t));
            size_t len = 0;
            while (len < maxChars && str[len]) len++;
            if (len > 0) r.desc = ToUtf8(std::wstring(str, len));
        }
        CloseServiceHandle(s);
    }

    for (auto& r : rows) {
        r.display = ResolveIndirectString(r.display);
        if (r.display.empty()) r.display = r.name;
        r.desc = ResolveIndirectString(r.desc);
    }

    std::sort(rows.begin(), rows.end(), [](const SvcRow& a, const SvcRow& b) {
        bool ar = a.stateCode == SERVICE_RUNNING;
        bool br = b.stateCode == SERVICE_RUNNING;
        if (ar != br) return ar;                     // 运行中的排前面
        return a.display < b.display;
    });

    std::ostringstream o;
    o << "{\"elevated\":" << (IsElevated() ? "true" : "false")
      << ",\"total\":" << rows.size()
      << ",\"items\":[";
    bool first = true;
    for (auto& r : rows) {
        if (!first) o << ",";
        first = false;
        o << "{\"name\":\"" << JsonEscape(r.name) << "\""
          << ",\"display\":\"" << JsonEscape(r.display) << "\""
          << ",\"desc\":\"" << JsonEscape(r.desc) << "\""
          << ",\"state\":\"" << SvcStateText(r.stateCode) << "\""
          << ",\"startType\":\"" << SvcStartText(r.startCode, r.delayed) << "\""
          << ",\"type\":\"" << SvcTypeText(r.typeCode) << "\""
          << ",\"pid\":" << r.pid
          << ",\"canStop\":" << (r.canStop ? "true" : "false")
          << ",\"canPause\":" << (r.canPause ? "true" : "false")
          << ",\"protected\":" << (r.prot ? "true" : "false")
          << "}";
    }
    o << "]}";
    CloseServiceHandle(scm);
    return o.str();
}

static std::string SvcCtlJson(const std::string& spec) {
    if (!IsElevated()) return "{\"error\":\"NEED_ADMIN\"}";

    SC_HANDLE scm = OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT);
    if (!scm) return "{\"error\":\"SCM_FAILED\",\"detail\":\"" + JsonEscape(WinErrText()) + "\"}";

    std::ostringstream steps;
    bool firstStep = true;
    bool allOk = true;

    auto pushStep = [&](const std::string& target, const std::string& action,
                        bool ok, const std::string& msg, const std::string& state) {
        if (!firstStep) steps << ",";
        firstStep = false;
        if (!ok) allOk = false;
        steps << "{\"target\":\"" << JsonEscape(target) << "\""
              << ",\"action\":\"" << JsonEscape(action) << "\""
              << ",\"ok\":" << (ok ? "true" : "false")
              << ",\"msg\":\"" << JsonEscape(msg) << "\""
              << ",\"state\":\"" << state << "\"}";
    };

    size_t p = 0;
    while (p <= spec.size()) {
        size_t q = spec.find('|', p);
        if (q == std::string::npos) q = spec.size();
        std::string item = Trim(spec.substr(p, q - p));
        p = q + 1;
        if (item.empty()) continue;

        size_t colon = item.find(':');
        if (colon == std::string::npos) {
            pushStep(item, "?", false, "指令格式不正确", "");
            continue;
        }
        std::string action = item.substr(0, colon);
        std::string target = item.substr(colon + 1);
        std::string value;
        size_t eq = target.find('=');
        if (eq != std::string::npos) { value = target.substr(eq + 1); target = target.substr(0, eq); }
        target = Trim(target);
        if (target.empty()) { pushStep(item, action, false, "服务名为空", ""); continue; }
        if (IsProtectedSvc(target)) { pushStep(target, action, false, "该服务受保护，已拒绝", ""); continue; }

        std::wstring wname = ToWide(target);

        if (action == "start" || action == "stop" || action == "restart") {
            bool needStop = (action != "start");
            bool needStart = (action != "stop");
            bool ok = true;
            std::string msg;

            if (needStop) {
                SC_HANDLE s = OpenServiceW(scm, wname.c_str(), SERVICE_STOP | SERVICE_QUERY_STATUS);
                if (!s) {
                    ok = false;
                    msg = WinErrText();
                } else {
                    SERVICE_STATUS ss{};
                    if (!ControlService(s, SERVICE_CONTROL_STOP, &ss)) {
                        DWORD e = GetLastError();
                        if (e == ERROR_SERVICE_NOT_ACTIVE) msg = "已是停止状态";
                        else { ok = false; msg = WinErrText(e); }
                    } else {
                        DWORD st = WaitSvcStateOf(s, SERVICE_STOPPED, 15000);
                        ok = (st == SERVICE_STOPPED);
                        msg = ok ? "已停止" : "停止超时";
                    }
                    CloseServiceHandle(s);
                }
                if (action == "stop") {
                    pushStep(target, action, ok, msg, ok ? "stopped" : "unknown");
                    continue;
                }
            }

            if (ok && needStart) {
                SC_HANDLE s = OpenServiceW(scm, wname.c_str(), SERVICE_START | SERVICE_QUERY_STATUS);
                if (!s) {
                    ok = false;
                    msg = WinErrText();
                } else {
                    if (!StartServiceW(s, 0, nullptr)) {
                        DWORD e = GetLastError();
                        if (e == ERROR_SERVICE_ALREADY_RUNNING) msg = "已在运行";
                        else { ok = false; msg = WinErrText(e); }
                    } else {
                        DWORD st = WaitSvcStateOf(s, SERVICE_RUNNING, 15000);
                        ok = (st == SERVICE_RUNNING);
                        msg = ok ? "已启动" : "启动未完成";
                    }
                    CloseServiceHandle(s);
                }
            }
            if (action == "restart") msg = ok ? "已重启" : msg;
            pushStep(target, action, ok, msg, ok ? "running" : "unknown");
            continue;
        }

        if (action == "starttype") {
            DWORD st = SERVICE_NO_CHANGE;
            bool delayed = false;
            std::string label;
            if (value == "auto") { st = SERVICE_AUTO_START; label = "自动"; }
            else if (value == "auto-delayed" || value == "delayed") { st = SERVICE_AUTO_START; delayed = true; label = "自动（延迟）"; }
            else if (value == "manual" || value == "demand") { st = SERVICE_DEMAND_START; label = "手动"; }
            else if (value == "disabled") { st = SERVICE_DISABLED; label = "禁用"; }
            else { pushStep(target, action, false, "启动类型不合法", ""); continue; }

            SC_HANDLE s = OpenServiceW(scm, wname.c_str(),
                                       SERVICE_CHANGE_CONFIG | SERVICE_QUERY_CONFIG | SERVICE_QUERY_STATUS);
            if (!s) {
                pushStep(target, action, false, WinErrText(), "");
                continue;
            }
            BOOL ok = ChangeServiceConfigW(s, SERVICE_NO_CHANGE, st, SERVICE_NO_CHANGE,
                                           nullptr, nullptr, nullptr, nullptr, nullptr, nullptr, nullptr);
            std::string msg = ok ? ("已设置为 " + label) : WinErrText();
            if (ok) {
                SERVICE_DELAYED_AUTO_START_INFO di{};
                di.fDelayedAutostart = delayed ? TRUE : FALSE;
                ChangeServiceConfig2W(s, SERVICE_CONFIG_DELAYED_AUTO_START_INFO, &di);
            }
            CloseServiceHandle(s);
            pushStep(target, action, ok != FALSE, msg, "");
            continue;
        }

        pushStep(target, action, false, "未知操作", "");
    }

    CloseServiceHandle(scm);
    std::ostringstream o;
    o << "{\"ok\":" << (allOk ? "true" : "false") << ",\"steps\":[" << steps.str() << "]}";
    return o.str();
}

// ---------- 输出 ----------
static std::string g_outPath;


static void EmitJson(const std::string& s) {
    if (!g_outPath.empty()) {
        std::ofstream of(ToWide(g_outPath), std::ios::binary | std::ios::trunc);
        if (of) { of << s; of.close(); return; }
    }
    std::cout << s << std::endl;
}

static void PrintJson(const std::vector<Check>& items, const std::string& fixedId, bool fixOk, const std::string& fixMsg) {
    int okCount = 0;
    for (auto& c : items) if (c.status == "ok") okCount++;
    int score = items.empty() ? 0 : (int)(okCount * 100 / items.size());

    std::ostringstream o;
    o << "{";
    o << "\"elevated\":" << (IsElevated() ? "true" : "false") << ",";
    o << "\"score\":" << score << ",";
    o << "\"okCount\":" << okCount << ",";
    o << "\"total\":" << items.size() << ",";
    if (!fixedId.empty()) {
        o << "\"fix\":{\"id\":\"" << JsonEscape(fixedId) << "\",\"ok\":" << (fixOk ? "true" : "false")
          << ",\"message\":\"" << JsonEscape(fixMsg) << "\"},";
    }
    o << "\"items\":[";
    for (size_t i = 0; i < items.size(); i++) {
        auto& c = items[i];
        if (i) o << ",";
        o << "{\"id\":\"" << JsonEscape(c.id) << "\""
          << ",\"name\":\"" << JsonEscape(c.name) << "\""
          << ",\"status\":\"" << JsonEscape(c.status) << "\""
          << ",\"detail\":\"" << JsonEscape(c.detail) << "\""
          << ",\"fixable\":" << (c.fixable ? "true" : "false")
          << ",\"fixLabel\":\"" << JsonEscape(c.fixLabel) << "\"}";
    }
    o << "]}";

    if (!g_outPath.empty()) {
        // 提权进程无法回传管道，改为写文件
        std::ofstream of(ToWide(g_outPath), std::ios::binary | std::ios::trunc);
        if (of) { of << o.str(); of.close(); return; }
    }
    std::cout << o.str() << std::endl;
}

int wmain(int argc, wchar_t** argv) {
    WSADATA wsa{};
    WSAStartup(MAKEWORD(2, 2), &wsa);
    SetConsoleOutputCP(CP_UTF8);

    std::vector<std::string> args;
    for (int i = 1; i < argc; i++) {
        std::string a = ToUtf8(argv[i]);
        if (a == "--out" && i + 1 < argc) { g_outPath = ToUtf8(argv[i + 1]); i++; continue; }
        if (a == "--progress") { g_progress = true; continue; }
        args.push_back(a);
    }

    if (!args.empty() && args[0] == "--version") {
        std::cout << "{\"version\":\"2.4.114\"}" << std::endl;
        WSACleanup();
        return 0;
    }

    if (!args.empty() && args[0] == "--estimate") {
        std::string id = args.size() > 1 ? args[1] : "";
        EmitJson(EstimateJson(id));
        WSACleanup();
        return 0;
    }

    if (!args.empty() && args[0] == "--harden") {
        std::string act = args.size() > 1 ? args[1] : "";
        if (act == "all") EmitJson(HardenAllJson());
        else EmitJson(HardenJson(act));
        WSACleanup();
        return 0;
    }

    if (!args.empty() && args[0] == "--secaudit") {
        EmitJson(SecAuditJson());
        WSACleanup();
        return 0;
    }

    if (!args.empty() && args[0] == "--vulnscan") {
        std::string ip = args.size() > 1 ? args[1] : "127.0.0.1";
        EmitJson(VulnScanJson(ip));
        WSACleanup();
        return 0;
    }

    if (!args.empty() && args[0] == "--upload") {
        std::string file = args.size() > 1 ? args[1] : "";
        std::string url  = args.size() > 2 ? args[2] : "";
        std::string user = args.size() > 3 ? args[3] : "";
        std::string pass = args.size() > 4 ? args[4] : "";
        if (file.empty() || url.empty()) { EmitJson("{\"ok\":false,\"error\":\"参数不足\"}"); WSACleanup(); return 0; }
        EmitJson(UploadFileJson(file, url, user, pass));
        WSACleanup();
        return 0;
    }

    if (!args.empty() && args[0] == "--portscan") {
        std::string target = args.size() > 1 ? args[1] : "";
        bool full = (args.size() > 2 && args[2] == "full");
        if (target.empty()) { EmitJson("{\"error\":\"缺少目标地址\"}"); WSACleanup(); return 0; }
        EmitJson(PortScanJson(target, full, 600));
        WSACleanup();
        return 0;
    }

    if (!args.empty() && args[0] == "--conns") {
        EmitJson(ConnsJson());
        WSACleanup();
        return 0;
    }

    if (!args.empty() && args[0] == "--bsodscan") {
        EmitJson(BsodScanJson());
        WSACleanup();
        return 0;
    }

    if (!args.empty() && args[0] == "--bsodfix") {
        std::string act = args.size() > 1 ? args[1] : "";
        EmitJson(BsodFixJson(act));
        WSACleanup();
        return 0;
    }

    if (!args.empty() && args[0] == "--ldstatus") {
        EmitJson(LdStatusJson());
        WSACleanup();
        return 0;
    }

    if (!args.empty() && args[0] == "--ldctl") {
        std::string act = args.size() > 1 ? args[1] : "status";
        if (act == "start") EmitJson(LdCtlJson(true));
        else if (act == "stop") EmitJson(LdCtlJson(false));
        else EmitJson(LdStatusJson());
        WSACleanup();
        return 0;
    }

    if (!args.empty() && args[0] == "--proclist") {
        EmitJson(ProcListJson());
        WSACleanup();
        return 0;
    }

    if (!args.empty() && args[0] == "--prockill") {
        DWORD pid = 0;
        if (args.size() > 1) { try { pid = (DWORD)std::stoul(args[1]); } catch (...) { pid = 0; } }
        if (pid == 0) { EmitJson("{\"ok\":false,\"error\":\"BAD_PID\"}"); WSACleanup(); return 0; }
        std::string r = ProcKillJson(pid);
        EmitJson(r);
        WSACleanup();
        return (r.find("\"ok\":true") != std::string::npos) ? 0 : 1;
    }

    if (!args.empty() && args[0] == "--svclist") {
        EmitJson(SvcListJson());
        WSACleanup();
        return 0;
    }

    if (!args.empty() && args[0] == "--svcctl") {
        if (!IsElevated()) { EmitJson("{\"error\":\"NEED_ADMIN\"}"); WSACleanup(); return 2; }
        std::string spec = args.size() > 1 ? args[1] : "";
        std::string r = SvcCtlJson(spec);
        EmitJson(r);
        WSACleanup();
        return (r.find("\"ok\":true") != std::string::npos) ? 0 : 1;
    }

    if (!args.empty() && args[0] == "--ports") {
        EmitJson(PortsJson());
        WSACleanup();
        return 0;
    }

    if (!args.empty() && args[0] == "--wifi") {
        EmitJson(WifiJson());
        WSACleanup();
        return 0;
    }

    if (!args.empty() && args[0] == "--wol") {
        std::string mac = args.size() > 1 ? args[1] : "";
        EmitJson(WolJson(mac));
        WSACleanup();
        return 0;
    }

    if (!args.empty() && args[0] == "--netinfo") {
        EmitJson(NetOverviewJson());
        WSACleanup();
        return 0;
    }

    if (!args.empty() && args[0] == "--publicip") {
        EmitJson(PublicIpJson());
        WSACleanup();
        return 0;
    }

    if (!args.empty() && args[0] == "--lanscan") {
        bool deep = (args.size() > 1 && args[1] == "deep");
        EmitJson(LanScanJson(deep));
        WSACleanup();
        return 0;
    }

    if (!args.empty() && args[0] == "--speedtest") {
        int downMB = 10, upMB = 0;
        if (args.size() > 1) { try { downMB = std::stoi(args[1]); } catch (...) {} }
        if (args.size() > 2) { try { upMB = std::stoi(args[2]); } catch (...) {} }
        EmitJson(SpeedTestJson(downMB, upMB));
        WSACleanup();
        return 0;
    }

    if (!args.empty() && args[0] == "--bigfiles") {
        unsigned long long minMB = 300;
        if (args.size() > 1) {
            try { minMB = (unsigned long long)std::stoull(args[1]); } catch (...) { minMB = 300; }
        }
        if (minMB < 10) minMB = 10;

        std::wstring drive;
        if (args.size() > 2) {
            std::string d = args[2];
            if (d.size() == 2 && d[1] == ':') {
                wchar_t c = (wchar_t)toupper((unsigned char)d[0]);
                drive = std::wstring(1, c) + L":";
                if (GetDriveTypeW(drive.c_str()) != DRIVE_FIXED) drive.clear();
            }
        }

        int budget = 150;
        if (args.size() > 3) {
            try { budget = std::stoi(args[3]); } catch (...) { budget = 150; }
        }
        if (budget < 10) budget = 10;

        EmitJson(BigFilesJson(minMB, 100, drive, budget));
        WSACleanup();
        return 0;
    }

    if (!args.empty() && args[0] == "--secscan") {
        EmitJson(SecScanJson());
        WSACleanup();
        return 0;
    }

    if (!args.empty() && args[0] == "--clean-scan") {
        EmitJson(CleanScanJson());
        WSACleanup();
        return 0;
    }

    if (!args.empty() && args[0] == "--clean") {
        if (!IsElevated()) {
            EmitJson("{\"error\":\"NEED_ADMIN\"}");
            WSACleanup();
            return 2;
        }
        std::vector<std::string> ids;
        std::string all = args.size() > 1 ? args[1] : "";
        size_t p = 0;
        while (p < all.size()) {
            size_t q = all.find(',', p);
            if (q == std::string::npos) q = all.size();
            if (q > p) ids.push_back(all.substr(p, q - p));
            p = q + 1;
        }
        EmitJson(CleanRunJson(ids));
        WSACleanup();
        return 0;
    }

    if (!args.empty() && args[0] == "--fix") {
        if (!IsElevated()) {
            PrintJson(DoScan(), "", false, "需要管理员权限");
            WSACleanup();
            return 2;
        }
        std::string id = args.size() > 1 ? args[1] : "";
        std::string msg;
        bool ok = RunFix(id, msg);
        PrintJson(DoScan(), id, ok, msg);
        WSACleanup();
        return ok ? 0 : 1;
    }

    if (!args.empty() && args[0] == "--fix-all") {
        if (!IsElevated()) {
            PrintJson(DoScan(), "", false, "需要管理员权限");
            WSACleanup();
            return 2;
        }
        auto items = DoScan();
        std::string lastId, lastMsg;
        bool any = false, allOk = true;
        for (auto& c : items) {
            if (!c.fixable) continue;
            std::string m;
            bool r = RunFix(c.id, m);
            any = true;
            lastId = c.id; lastMsg = m + "；";
            if (!r) allOk = false;
        }
        if (!any) { PrintJson(DoScan(), "", true, "没有需要修复的项目"); }
        else PrintJson(DoScan(), lastId, allOk, lastMsg);
        WSACleanup();
        return allOk ? 0 : 1;
    }

    // 默认 --scan
    PrintJson(DoScan(), "", false, "");
    WSACleanup();
    return 0;
}
