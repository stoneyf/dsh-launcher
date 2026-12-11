' 隐藏窗口运行 bsk daemon（计划任务用；0 = 隐藏，False = 不等它退出）
Set sh = CreateObject("WScript.Shell")
sh.Run "D:\dsh-launcher\scripts\bsk-daemon.cmd", 0, False
