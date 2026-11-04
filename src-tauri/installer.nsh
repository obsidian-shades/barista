; Explorer's thumbnails for .barista projects (thumbs/): registered for the installing user, removed on uninstall.
!macro NSIS_HOOK_POSTINSTALL
  ExecWait '"$SYSDIR\regsvr32.exe" /s "$INSTDIR\barista_thumbs.dll"'
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ExecWait '"$SYSDIR\regsvr32.exe" /s /u "$INSTDIR\barista_thumbs.dll"'
!macroend
