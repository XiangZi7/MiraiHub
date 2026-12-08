Var MiraiHubPreviousInstall

; 安装前保留旧资源清单，等新文件写入后再清理。
!macro NSIS_HOOK_PREINSTALL
  InitPluginsDir
  StrCpy $MiraiHubPreviousInstall 0
  ReadRegStr $0 SHCTX "${MANUPRODUCTKEY}" ""
  StrCmp $0 "" miraihub_save_manifest_done
  GetFullPathName $0 "$0"
  GetFullPathName $1 "$INSTDIR"
  StrCmp $0 $1 0 miraihub_save_manifest_done
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR\${MAINBINARYNAME}.exe") i.r0'
  IntOp $0 $0 & 0x410 ; DIRECTORY | REPARSE_POINT
  StrCmp $0 0 0 miraihub_save_manifest_done
  StrCpy $MiraiHubPreviousInstall 1

  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR\dist") i.r0'
  IntOp $0 $0 & 0x410
  StrCmp $0 16 0 miraihub_save_manifest_done
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR\dist\frontend.ini") i.r0'
  IntOp $0 $0 & 0x410
  StrCmp $0 0 0 miraihub_save_manifest_done
  CopyFiles /SILENT /FILESONLY "$INSTDIR\dist\frontend.ini" "$PLUGINSDIR"
  miraihub_save_manifest_done:
  ClearErrors
!macroend

; Extend Tauri's existing uninstall entry. SHCTX follows the install mode;
; Tauri removes this entire entry during uninstall.
!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr SHCTX "${UNINSTKEY}" "Comments" "MiraiHub - 一站式服务器与开发基础设施工作台"
  WriteRegStr SHCTX "${UNINSTKEY}" "HelpLink" "${HOMEPAGE}/issues"
  WriteRegStr SHCTX "${UNINSTKEY}" "URLUpdateInfo" "${HOMEPAGE}/releases/latest"

  ; 仅清理旧版安装留下的前端包及旧清单中列出的文件。
  StrCmp $MiraiHubPreviousInstall 1 0 miraihub_cleanup_done
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR") i.r0'
  IntOp $0 $0 & 0x410
  StrCmp $0 16 0 miraihub_cleanup_done
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR\dist") i.r0'
  IntOp $0 $0 & 0x410
  StrCmp $0 16 0 miraihub_cleanup_done
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR\dist\frontend.ini") i.r0'
  IntOp $0 $0 & 0x410
  StrCmp $0 0 0 miraihub_cleanup_done
  ReadINIStr $0 "$INSTDIR\dist\frontend.ini" "Files" "index.html"
  StrLen $0 $0
  StrCmp $0 64 0 miraihub_cleanup_done
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR\dist\frontend.zip") i.r0'
  IntOp $0 $0 & 0x410
  StrCmp $0 0 0 miraihub_cleanup_assets
  Delete "$INSTDIR\dist\frontend.zip"

  miraihub_cleanup_assets:
  IfFileExists "$PLUGINSDIR\frontend.ini" 0 miraihub_cleanup_done
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR\dist\assets") i.r0'
  IntOp $0 $0 & 0x410
  StrCmp $0 16 0 miraihub_cleanup_done
  ClearErrors
  FindFirst $0 $1 "$INSTDIR\dist\assets\*"
  IfErrors miraihub_cleanup_done

  miraihub_cleanup_next_file:
  ReadINIStr $2 "$PLUGINSDIR\frontend.ini" "Files" "assets/$1"
  StrLen $2 $2
  StrCmp $2 64 0 miraihub_cleanup_advance
  ReadINIStr $2 "$INSTDIR\dist\frontend.ini" "Files" "assets/$1"
  StrCmp $2 "" 0 miraihub_cleanup_advance
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR\dist\assets\$1") i.r2'
  IntOp $2 $2 & 0x410
  StrCmp $2 0 0 miraihub_cleanup_advance
  Delete "$INSTDIR\dist\assets\$1"

  miraihub_cleanup_advance:
  ClearErrors
  FindNext $0 $1
  IfErrors 0 miraihub_cleanup_next_file
  FindClose $0
  miraihub_cleanup_done:
  ClearErrors
!macroend
