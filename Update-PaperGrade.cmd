@echo off
setlocal
powershell.exe -NoProfile -File "%~dp0Update-PaperGrade.ps1"
if errorlevel 1 echo Update was not completed. Read the message above.
pause
