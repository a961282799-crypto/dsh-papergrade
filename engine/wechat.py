"""Windows WeChat desktop adapter. No global send hotkey or blind coordinates."""
import os
from pathlib import Path
import struct
import time


def ensure(ok, message):
    if not ok:
        raise ValueError(message)


def choose(rows, name, expected):
    matches = [(title, row) for title, row in rows if name in title and (not expected or expected == title)]
    ensure(len(matches) == 1, "微信联系人无匹配或不唯一，请核对完整备注")
    return matches[0]


def execute(data, driver):
    name, expected = data["name"], data.get("expected", "")
    ensure(len(name) >= 2 and (not expected or name in expected), "请核对姓名和备注")
    title, row = choose(driver.contacts(name), name, expected)
    if not data.get("send"):
        return {"title": title}
    ensure(title == expected and expected, "收件人未锁定")
    file = Path(data["file"]).resolve(strict=True)
    ensure(file.suffix == ".pdf" and file.is_file(), "缺少批改附件")
    driver.open(row, title)
    driver.check_chat(title)
    driver.send_pdf(title, file)
    driver.check_chat(title)
    driver.send_text(title, data["message"])
    return {"title": title, "status": "submitted"}


class WindowsWeChat:
    def __init__(self):
        ensure(os.name == "nt", "自动发送需要 Windows 桌面微信")
        import win32gui
        import win32clipboard
        import win32api
        import win32process
        from pywinauto import Desktop
        from pywinauto.keyboard import send_keys
        self.gui, self.cb, self.keys = win32gui, win32clipboard, send_keys
        self.desktop = Desktop(backend="uia")
        windows = []
        for w in self.desktop.windows(title_re=r"^(微信|Weixin|WeChat)$", visible_only=True):
            try:
                proc = win32api.OpenProcess(0x0410, False, w.process_id())
                exe = Path(win32process.GetModuleFileNameEx(proc, 0)).name.lower()
                proc.Close()
                if exe in ("weixin.exe", "wechat.exe"):
                    windows.append(w)
            except Exception:
                continue
        ensure(len(windows) == 1, "请打开唯一的微信主窗口并启用系统辅助功能")
        self.win = windows[0]
        self.win.set_focus()
        self.focus()

    def focus(self):
        ensure(self.gui.GetForegroundWindow() == self.win.handle, "微信失去焦点，停止操作")

    @staticmethod
    def find(root, kind, names=None):
        return [c for c in root.descendants(control_type=kind)
                if c.is_visible() and (names is None or c.window_text().strip() in names)]

    def one(self, root, kind, names):
        elements = self.find(root, kind, names)
        ensure(len(elements) == 1, "无法唯一定位微信控件，请检查微信版本和辅助功能")
        return elements[0]

    def paste(self, value, file=False):
        self.focus()
        cb = self.cb
        cb.OpenClipboard()
        try:
            cb.EmptyClipboard()
            if file:
                header = struct.pack("<IiiII", 20, 0, 0, 0, 1)
                cb.SetClipboardData(15, header + (str(value) + "\0\0").encode("utf-16le"))
            else:
                cb.SetClipboardText(value, 13)
        finally:
            cb.CloseClipboard()
        self.focus()
        self.keys("^v", pause=.07)
        time.sleep(.65)

    def contacts(self, name):
        self.focus()
        self.keys("^f")
        time.sleep(.4)
        search = self.one(self.win, "Edit", {"搜索", "Search", "搜索联系人"})
        search.click_input()
        self.focus()
        ensure(search.has_keyboard_focus(), "搜索框失去焦点")
        self.keys("^a")
        self.paste(name)
        time.sleep(.65)
        # Only rows in a labelled contacts section. Ignore chats, history,
        # public accounts, web results, and unlabelled search results.
        rows = []
        for group in self.find(self.win, "List"):
            in_contacts = group.window_text().strip() in ("联系人", "Contacts")
            for row in group.children():
                title = row.window_text().strip()
                if title in ("联系人", "Contacts"):
                    in_contacts = True
                    continue
                if title in ("群聊", "群聊记录", "公众号", "聊天记录", "网络结果", "功能", "小程序",
                             "Group Chats", "Official Accounts", "Chat History", "常用", "最近使用"):
                    in_contacts = False
                if in_contacts and row.element_info.control_type == "ListItem" and row.is_visible():
                    remark = title.splitlines()[0] if title else ""
                    if name in remark and len(remark) <= 100:
                        rows.append((remark, row))
        return rows

    def open(self, row, title):
        self.focus()
        ensure(row.window_text().strip().splitlines()[0] == title, "联系人列表已变化")
        row.click_input()
        time.sleep(.9)

    def editor(self, title):
        editors = [e for e in self.find(self.win, "Edit")
                   if e.window_text().strip() in ("输入", "输入消息", "消息", title, "Send a message")
                   and e.rectangle().top > self.win.rectangle().mid_point().y]
        ensure(len(editors) == 1, "无法唯一定位聊天输入框")
        return editors[0]

    def check_chat(self, title):
        self.focus()
        # Require a separate title element above the chat history on the right.
        box = self.win.rectangle()
        history = self.one(self.win, "List", {"消息", "消息列表", "Messages"})
        h = history.rectangle()
        labels = [e for e in self.find(self.win, "Text", {title})
                  if e.rectangle().left >= h.left and box.top <= e.rectangle().top < h.top]
        ensure(len(labels) == 1, "聊天标题与已确认的完整备注不符")
        return history

    def prepare(self, title):
        editor = self.editor(title)
        try:
            draft = editor.iface_value.CurrentValue
        except Exception:
            draft = editor.iface_text.DocumentRange.GetText(-1)
        ensure(not draft.strip(), "聊天框有草稿，已暂停发送")
        editor.click_input()
        self.check_chat(title)
        ensure(editor.has_keyboard_focus(), "聊天框已失去焦点")

    def send_pdf(self, title, file):
        self.prepare(title)
        self.paste(file, True)
        dialogs = [d for d in self.desktop.windows(process=self.win.process_id(), visible_only=True)
                   if d.handle == self.gui.GetForegroundWindow() and d.handle != self.win.handle]
        if not dialogs:
            dialogs = self.find(self.win, "Window")
        ensure(len(dialogs) == 1, "无法核验发送文件对话框")
        d = dialogs[0]
        self.one(d, "Text", {file.name})
        self.one(d, "Text", {title, "发送给：" + title, "发送给: " + title})
        button = self.one(d, "Button", {"发送", "发送(S)", "Send"})
        ensure(self.gui.GetForegroundWindow() in (d.handle, self.win.handle), "发送窗口失去焦点")
        button.click_input()
        time.sleep(1.25)
        history = self.check_chat(title)
        ensure(any(file.name in r.window_text() for r in history.children()[-4:]),
               "无法确认文件提交，请人工检查微信记录")

    def send_text(self, title, message):
        self.prepare(title)
        self.paste(message)
        self.check_chat(title)
        editor = self.editor(title)
        try:
            actual = editor.iface_value.CurrentValue
        except Exception:
            actual = editor.iface_text.DocumentRange.GetText(-1)
        ensure(actual.replace("\r", "").strip() == message.replace("\r", "").strip(), "反馈文案核对失败")
        button = self.one(self.win, "Button", {"发送", "发送(S)", "Send"})
        self.check_chat(title)
        button.click_input()
        time.sleep(.8)
        history = self.check_chat(title)
        ensure(any(message.strip().replace("\r", "") in r.window_text().replace("\r", "")
                   for r in history.children()[-4:]), "无法确认文案提交，请检查微信记录")


def wechat(data):
    try:
        return execute(data, WindowsWeChat())
    except ValueError:
        raise
    except Exception:
        raise ValueError("微信控件不可读或状态异常，请检查辅助功能及聊天记录") from None
