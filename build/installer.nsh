; 文件关联（P1-39）：安装时写、卸载时清、便携版不写。
;
; 为什么自己写而不是用 electron-builder 的 fileAssociations 字段：
;   运行时的「设为默认打开方式」(main.js 的 app:register-default) 写的是
;   PvImageWorkbench.Image 这个 ProgID。自动生成的 ProgID 由内部规则拼出来，
;   两套 ProgID 并存 = 右键「打开方式」里出现两个「阅图」，用户分不清。
;
; 为什么写 HKCU 而不是 HKCR：
;   HKCR 是 HKLM\Software\Classes 与 HKCU\Software\Classes 的合并视图。
;   写 HKCR 实际要管理员权限，而本安装器默认按用户安装（perMachine=false）。
;   写 HKCU 的 Classes 效果相同，且卸载不需要提权。
;
; 关于「双击 .jpg 直接打开」能做到哪一步：
;   Win10/11 有 UserChoice 哈希保护，程序不能静默抢走默认。所以这里的做法是
;   **仅当该扩展还没有用户选择过**（没有 UserChoice 项）时才写默认值 ——
;   新机器上双击即用；用户已指定过别的程序就不覆盖（那是用户的选择，不是我们的）。
;   UserChoice 已存在时本程序仍会出现在「打开方式」与「默认应用」列表里。

; ---------------------------------------------------------------------------
; 存储位置页（R2 安装 1）
;
; 用户原话：「安装页面在选安装位置下增加「存储位置」选择」。
; 为什么要在装的时候问、而不是装完再进设置改：装完那一刻缓存已经写到默认位置了，
; 用户再改只是搬一次家；而「不想往 C 盘写东西」这个念头恰恰出现在装的时候。
;
; 选的结果写在 `<安装目录>\data-dir.txt`（UTF-16LE），主进程启动时读它。
; 为什么不写注册表：主进程读注册表要起 `reg query`，它的输出走控制台代码页，
; 中文路径在 UTF-8 解码下会烂；文件没有这个歧义，而且它天然跟着安装目录走
; （卸载时随 $INSTDIR 一起没了）。
;
; 留空 = 默认位置（%APPDATA%\阅图）。选了的目录只放**我们自己的**文件
; （settings.json / thumbs / models / logs / .pvrecover），卸载时也只删这几个名字。
; ---------------------------------------------------------------------------
!include "LogicLib.nsh"
!include "nsDialogs.nsh"
!include "FileFunc.nsh"

/* 整段只在安装器那一趟编译。
   卸载器那一趟也会 include 本文件，但那里没有页面 —— 留着就是
   「install function not referenced」「Variable not referenced」两条警告，
   而 electron-builder 把 warning 当 error（两次踩到，都是这么红的）。 */
!ifndef BUILD_UNINSTALLER

var pvDataDir
var pvDataDirCtl
var pvInstallCtl

/** 去掉尾部反斜杠：`D:\pvdata\` 与 `D:\pvdata` 在主进程里是两条不同的设置值 */
!macro PvTrimSlash VAR
  StrCpy $R2 ${VAR} 1 -1
  ${If} $R2 == "\"
    StrCpy ${VAR} ${VAR} -1
  ${EndIf}
!macroend

/** 把 /PVDataDir= 的值剥掉引号（用户可能写成 /PVDataDir="D:\My Data"） */
!macro PvStripQuotes VAR
  StrCpy $R2 ${VAR} 1
  StrCmp $R2 '"' 0 +3
    StrCpy ${VAR} ${VAR} -1 1
    StrCpy ${VAR} ${VAR} -1
!macroend

/* 去掉「为哪位用户安装」这一页（multiUserUi.nsh 的 PAGE_INSTALL_MODE）。
 *
 * 为什么能跳过：那个页面的 PRE 函数会先执行 customInstallMode（官方扩展点），
 * 只要把 $isForceCurrentInstall 置 1，它就会 setInstallModePerUser 之后立刻 Abort ——
 * 页面根本画不出来，安装直接按当前用户继续。
 *
 * 为什么不改成 perMachine: true：那会强制装到 Program Files、每次安装都要过 UAC，
 * 而本程序写的是 HKCU、装在哪由用户自己选（用户习惯装 E 盘），不需要管理员。
 * 代价是这一版没有「为所有用户安装」选项 —— 单用户看图软件，这个选项本来也用不上。 */
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

!macro customInit
  ; 脚本化/静默安装可以直接指定：YueTu-1.1.1-x64.exe /S /D=E:\app /PVDataDir=E:\pvdata
  ${GetParameters} $R0
  ${GetOptions} $R0 "/PVDataDir=" $R1
  ${If} $R1 == ""
    ; 没带参数：覆盖安装先沿用上次选的位置（读安装目录里的 data-dir.txt）
    ; 用 $R4/$R5 而不是 $0/$2：customInit 跑在 .onInit 里，那里 $0 还有别的用途
    ${If} ${FileExists} "$INSTDIR\data-dir.txt"
      FileOpen $R4 "$INSTDIR\data-dir.txt" r
      FileReadUTF16LE $R4 $R5
      FileClose $R4
      ${If} $R5 != ""
        StrCpy $pvDataDir "$R5"
      ${EndIf}
    ${EndIf}
;：仍然没有就填默认位置。以前这里是空的、靠「留空 = 默认」这句话解释，
    ; 用户看不出到底会写到哪；现在直接把最终路径填进输入框，想改就改。
    ${If} $pvDataDir == ""
      StrCpy $pvDataDir "$APPDATA\阅图"
    ${EndIf}
  ${Else}
    !insertmacro PvStripQuotes $R1
    StrCpy $pvDataDir "$R1"
  ${EndIf}

;  第 4 项：把安装载荷提前释出到 $PLUGINSDIR。
  ; 原生流程把 File 放在安装段里，安装页的进度条会先被这 90MB 推满一次、
  ; 解压再从 0 开始，看起来就像「装完了又重来」，一路跳好几次。
  ; 挪到 .onInit（窗口还没出现）后，安装页只剩解压一段进度。
  ; 安装段里的那条 File 已在 extractAppPackage.nsh 里停用，见 tools/eb-prepare.cjs。
  ; 注意：7z 自身已是压缩数据，这里必须 SetCompress off，否则编译时会再压一遍。
  InitPluginsDir
  SetCompress off
  File /oname=$PLUGINSDIR\app-64.${COMPRESSION_METHOD} "${APP_64}"
  SetCompress auto
!macroend

!macro customPageAfterChangeDir
  Page custom pvDataPageCreate pvDataPageLeave
!macroend

/* 这一页把「安装位置」和「数据存储位置」并到一起。
 *
 * 为什么要合并：原来是两张几乎一样的页面（上面一句标题、下面一个路径框），
 * 中间隔一次「下一步」，用户要连点两次、还要回头确认自己刚才填对了没有。
 * 两个路径本来就是同一个决定的两半，放一页看得见彼此。
 *
 * 为什么不再用 electron-builder 的原生目录页：它的控件位置写死在 MUI 模板里，
 * 往上加第二组路径框只能靠 SHOW 钩子算坐标，比自绘一整页更脆。
 * 代价是 electron-builder 在原生目录页里附带的两个行为要自己补：
 *   ① 升级时跳过这一页（见下面的 isUpdated）；
 *   ② 安装目录必须落在 app 子目录里 —— 本页默认值已经带 yuetu，用户改也是改最终位置，
 *      所以不再自动追加，所见即所得。
 */
Function pvDataPageCreate
  /* 覆盖安装：两个路径都沿用上次的（customInit 已把 $pvDataDir 读好），
     不再拿一页去打扰用户。
     为什么不用 ${isUpdated}：那个宏内部调 StdUtils::TestParameter 插件，而模板里
     唯一还引用它的地方（允许改安装目录时的 skipPageIfUpdated）本轮已关掉 ——
     插件目录没被登记，直接编译不过。判命令行参数等价且不依赖插件：
     升级时 electron-builder 会把自己的卸载器以 `--updated _?=<旧目录>` 调起来。 */
  ${GetParameters} $R0
  ${GetOptions} $R0 "--updated" $R1
  ${IfNot} ${Errors}
    Abort
  ${EndIf}

  /* 这一页的标题：MUI_HEADER_TEXT 定义在 MUI2.nsh 里，而本文件在**卸载器那一趟**
     编译时被更早地 include（那时 MUI2 还没进来）。不判一下就整趟编译失败，
     报错还只指向这一行，看不出是「卸载器那一趟没有 MUI」。
     判了之后：安装器那趟有标题，卸载器那趟跳过（它压根没有页面）。 */
  !ifmacrodef MUI_HEADER_TEXT
    !insertmacro MUI_HEADER_TEXT "选择安装位置" "上面放程序文件，下面放缩略图缓存、设置与 AI 模型。两个都可以改。"
  !endif
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 0 100% 12u "程序安装位置："
  Pop $0
  ${NSD_CreateDirRequest} 0 13u -58u 13u "$INSTDIR"
  Pop $pvInstallCtl
  ${NSD_CreateButton} -54u 13u 54u 13u "浏览…"
  Pop $0
  ${NSD_OnClick} $0 pvInstallBrowse

  ${NSD_CreateLabel} 0 38u 100% 12u "数据存储位置（缩略图缓存、设置、AI 模型）："
  Pop $0
  ${NSD_CreateDirRequest} 0 51u -58u 13u "$pvDataDir"
  Pop $pvDataDirCtl
  ${NSD_CreateButton} -54u 51u 54u 13u "浏览…"
  Pop $0
  ${NSD_OnClick} $0 pvDataBrowse

  ${NSD_CreateLabel} 0 72u 100% 26u "数据目录里只放本程序自己的文件（设置、缩略图、模型、日志），$\r$\n卸载时也只删这几个名字，你自己放进去的其他文件不会被删。"
  Pop $0

  nsDialogs::Show
FunctionEnd

Function pvInstallBrowse
  ${NSD_GetText} $pvInstallCtl $0
  ${If} $0 == ""
    StrCpy $0 "$INSTDIR"
  ${EndIf}
  nsDialogs::SelectFolderDialog "选择安装位置" "$0"
  Pop $0
  ${If} $0 != error
    ${NSD_SetText} $pvInstallCtl "$0"
  ${EndIf}
FunctionEnd

Function pvDataBrowse
  ${NSD_GetText} $pvDataDirCtl $0
  ${If} $0 == ""
    StrCpy $0 "$pvDataDir"
  ${EndIf}
  nsDialogs::SelectFolderDialog "选择存储位置" "$0"
  Pop $0
  ${If} $0 != error
    ${NSD_SetText} $pvDataDirCtl "$0"
  ${EndIf}
FunctionEnd

Function pvDataPageLeave
  ; ---- 安装位置 ----
  ${NSD_GetText} $pvInstallCtl $1
  ${If} $1 == ""
    MessageBox MB_ICONEXCLAMATION|MB_OK "请填写程序安装位置。"
    Abort
  ${EndIf}
  !insertmacro PvTrimSlash $1
  ; 只认绝对路径。相对路径取决于进程工作目录，装完之后没法解释。
  StrCpy $0 $1 1 1
  StrCpy $2 $1 2
  ${If} $0 != ":"
  ${AndIf} $2 != "\\"
    MessageBox MB_ICONEXCLAMATION|MB_OK "安装位置要填完整路径（例如 D:\Software\阅图）。"
    Abort
  ${EndIf}
  ; 现场建一次：建不出来（权限/盘不存在）现在就说，别等装完了程序起不来
  ClearErrors
  CreateDirectory "$1"
  ${If} ${Errors}
    MessageBox MB_ICONEXCLAMATION|MB_OK "这个安装目录建不出来：$\r$\n$1$\r$\n请换一个。"
    Abort
  ${EndIf}
  StrCpy $INSTDIR "$1"

  ; ---- 数据存储位置 ----
  ${NSD_GetText} $pvDataDirCtl $pvDataDir
  ${If} $pvDataDir == ""
    StrCpy $pvDataDir "$APPDATA\阅图"
  ${EndIf}
  !insertmacro PvTrimSlash $pvDataDir
  StrCpy $0 $pvDataDir 1 1
  StrCpy $2 $pvDataDir 2
  ${If} $0 != ":"
  ${AndIf} $2 != "\\"
    MessageBox MB_ICONEXCLAMATION|MB_OK "数据存储位置要填完整路径（例如 D:\图片数据）。"
    Abort
  ${EndIf}
  ClearErrors
  CreateDirectory "$pvDataDir"
  ${If} ${Errors}
    MessageBox MB_ICONEXCLAMATION|MB_OK "这个目录建不出来：$\r$\n$pvDataDir$\r$\n请换一个。"
    Abort
  ${EndIf}
FunctionEnd

!endif ; BUILD_UNINSTALLER

!macro PvAssocExt EXT
  WriteRegNone HKCU "Software\Classes\${EXT}\OpenWithProgids" "PvImageWorkbench.Image"
  WriteRegNone HKCU "Software\Classes\SystemFileAssociations\${EXT}\OpenWithProgids" "PvImageWorkbench.Image"
  ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\${EXT}\UserChoice" "ProgId"
  StrCmp $0 "" 0 +2
    WriteRegStr HKCU "Software\Classes\${EXT}" "" "PvImageWorkbench.Image"
!macroend

!macro PvUnassocExt EXT
  DeleteRegValue HKCU "Software\Classes\${EXT}\OpenWithProgids" "PvImageWorkbench.Image"
  DeleteRegValue HKCU "Software\Classes\SystemFileAssociations\${EXT}\OpenWithProgids" "PvImageWorkbench.Image"
  ReadRegStr $0 HKCU "Software\Classes\${EXT}" ""
  StrCmp $0 "PvImageWorkbench.Image" 0 +2
    DeleteRegValue HKCU "Software\Classes\${EXT}" ""
!macroend

!macro customInstall
  ; 2026-12-15 改名（图片查看器 → 阅图）：旧版留下的「打开方式」条目要主动清掉，
  ; 否则右键菜单会同时出现「阅图」和「图片查看器」，用户分不清哪个是新的。
  ; ProgID（PvImageWorkbench.Image）两代共用，所以这里只清 Applications 与
  ; RegisteredApplications 这两处带产品名的键。
  DeleteRegKey HKCU "Software\Classes\Applications\图片查看器.exe"
  DeleteRegValue HKCU "Software\RegisteredApplications" "图片查看器"
  DeleteRegKey HKCU "Software\图片查看器"

  ; InstallDir 是「这是安装版」的标记：zip 便携版没有这一项，
  ; 运行时据此拒绝写注册表（便携包不该改用户系统的关联表）。
  WriteRegStr HKCU "Software\Classes\PvImageWorkbench.Image" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "Software\Classes\PvImageWorkbench.Image" "" "阅图 图片"
  WriteRegStr HKCU "Software\Classes\PvImageWorkbench.Image\DefaultIcon" "" "$INSTDIR\阅图.exe,0"
  WriteRegStr HKCU "Software\Classes\PvImageWorkbench.Image\shell\open" "FriendlyAppName" "阅图"
  WriteRegStr HKCU "Software\Classes\PvImageWorkbench.Image\shell\open\command" "" '"$INSTDIR\阅图.exe" "%1"'

  ; 右键「打开方式」列表靠 Applications\<exe> 出现
  WriteRegStr HKCU "Software\Classes\Applications\阅图.exe" "" "阅图"
  WriteRegStr HKCU "Software\Classes\Applications\阅图.exe\DefaultIcon" "" "$INSTDIR\阅图.exe,0"
  WriteRegStr HKCU "Software\Classes\Applications\阅图.exe\shell\open" "FriendlyAppName" "阅图"
  WriteRegStr HKCU "Software\Classes\Applications\阅图.exe\shell\open\command" "" '"$INSTDIR\阅图.exe" "%1"'

  ; 「设置 → 默认应用」里能搜到本程序，靠 Capabilities + RegisteredApplications
  WriteRegStr HKCU "Software\Classes\PvImageWorkbench.Capabilities" "ApplicationName" "阅图"
  WriteRegStr HKCU "Software\Classes\PvImageWorkbench.Capabilities" "ApplicationDescription" "轻量的看图 / 简单修图工具"
  WriteRegStr HKCU "Software\Classes\PvImageWorkbench.Capabilities" "ApplicationIcon" "$INSTDIR\阅图.exe,0"
  WriteRegStr HKCU "Software\RegisteredApplications" "阅图" "Software\Classes\PvImageWorkbench.Capabilities"

  !insertmacro PvAssocExt ".jpg"
  !insertmacro PvAssocExt ".jpeg"
  !insertmacro PvAssocExt ".jfif"
  !insertmacro PvAssocExt ".png"
  !insertmacro PvAssocExt ".webp"
  !insertmacro PvAssocExt ".bmp"
  !insertmacro PvAssocExt ".gif"
  !insertmacro PvAssocExt ".ico"
  !insertmacro PvAssocExt ".avif"

  WriteRegStr HKCU "Software\Classes\PvImageWorkbench.Capabilities\FileAssociations" ".jpg" "PvImageWorkbench.Image"
  WriteRegStr HKCU "Software\Classes\PvImageWorkbench.Capabilities\FileAssociations" ".jpeg" "PvImageWorkbench.Image"
  WriteRegStr HKCU "Software\Classes\PvImageWorkbench.Capabilities\FileAssociations" ".jfif" "PvImageWorkbench.Image"
  WriteRegStr HKCU "Software\Classes\PvImageWorkbench.Capabilities\FileAssociations" ".png" "PvImageWorkbench.Image"
  WriteRegStr HKCU "Software\Classes\PvImageWorkbench.Capabilities\FileAssociations" ".webp" "PvImageWorkbench.Image"
  WriteRegStr HKCU "Software\Classes\PvImageWorkbench.Capabilities\FileAssociations" ".bmp" "PvImageWorkbench.Image"
  WriteRegStr HKCU "Software\Classes\PvImageWorkbench.Capabilities\FileAssociations" ".gif" "PvImageWorkbench.Image"
  WriteRegStr HKCU "Software\Classes\PvImageWorkbench.Capabilities\FileAssociations" ".ico" "PvImageWorkbench.Image"
  WriteRegStr HKCU "Software\Classes\PvImageWorkbench.Capabilities\FileAssociations" ".avif" "PvImageWorkbench.Image"

  ; 资源管理器缓存不刷新的典型现象：装完双击还是老程序，重启才生效
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'

  ; 存储位置（用户在上面那页选的）。留空就删掉旧文件 ——
  ; 覆盖安装时用户从「D:\pvdata」改回默认，这一行必须把上次的选择清掉。
  ${If} $pvDataDir == ""
    Delete "$INSTDIR\data-dir.txt"
  ${Else}
    FileOpen $0 "$INSTDIR\data-dir.txt" w
    FileWriteUTF16LE $0 "$pvDataDir"
    FileClose $0
  ${EndIf}
!macroend

; 数据目录里只删**我们自己的名字**。
; 为什么不是 RMDir /r 整棵：那个目录是用户自己挑的（可能就是他放照片的文件夹），
; 删整棵 = 删他的照片。最后那个不带 /r 的 RMDir 只在「里面已经空了」时才成功。
!macro PvCleanDataDir DIR
  Delete "${DIR}\settings.json"
  Delete "${DIR}\settings.json.tmp"
  Delete "${DIR}\.pvrecover"
  Delete "${DIR}\.pvrecover.tmp"
  RMDir /r "${DIR}\thumbs"
  RMDir /r "${DIR}\models"
  RMDir /r "${DIR}\logs"
  RMDir "${DIR}"
!macroend

!macro customUnInstall
  DeleteRegKey HKCU "Software\Classes\PvImageWorkbench.Image"
  DeleteRegKey HKCU "Software\Classes\PvImageWorkbench.Capabilities"
  DeleteRegKey HKCU "Software\Classes\Applications\阅图.exe"
  DeleteRegValue HKCU "Software\RegisteredApplications" "阅图"

  !insertmacro PvUnassocExt ".jpg"
  !insertmacro PvUnassocExt ".jpeg"
  !insertmacro PvUnassocExt ".jfif"
  !insertmacro PvUnassocExt ".png"
  !insertmacro PvUnassocExt ".webp"
  !insertmacro PvUnassocExt ".bmp"
  !insertmacro PvUnassocExt ".gif"
  !insertmacro PvUnassocExt ".ico"
  !insertmacro PvUnassocExt ".avif"

  ; 数据与缓存（2026-12-05 用户要求：不要固定在 C 盘，卸载时全部删掉、不留文件）。
  ; 要清三处：
  ;   ① 程序里改过的数据目录 —— 运行时写进 HKCU\Software\阅图\DataDir；
  ;   ② 装的时候在「存储位置」页选的那个 —— 记在 $INSTDIR\data-dir.txt；
  ;   ③ 默认的 %APPDATA%\阅图 —— 两处都没改过时数据就在这里。
  ;
  ; ①② 可能指向同一个目录（程序里没改过，就一直用安装时选的），
  ; 所以要比较一次，别对同一棵树删两遍。
  ;
  ; **但升级不是卸载。** 装新版之前，electron-builder 会先跑**旧版**卸载器：
  ;     "old-uninstaller.exe" /S /KEEP_APP_DATA --updated _?=<旧安装目录>
  ; `/KEEP_APP_DATA` 就是给自定义脚本的一条契约：这次别动用户数据。
  ; 以前没判它，后果是「装个新版本 = 设置、最近打开、缩略图缓存、
  ; 下载好的 AI 模型（19MB）全没了」—— 2026-12-05 我第一次真机升级时
  ; 现场丢了 54MB 数据才发现（那台机器上的数据是从备份还原回来的）。
  ;
  ; `_?=` 只在上面那一处出现（正常卸载不带），本来想拿它当判据；但就地模式下
  ; NSIS 会先处理 `_?=` 自己，它在 $CMDLINE 里的形态不稳定（实测第一次跑还删了数据）。
  ; 所以判 electron-builder 明写的 `/KEEP_APP_DATA`。
  ;
  ; 为什么手写一个定长扫描而不 ${StrStr}：StrFunc 生成的函数在卸载段必须用
  ; `Call un.StrStr`，直接 ${StrStr} 会报 "Call must be used with function names
  ; starting with 'un.'"；而它那句实例化又只在卸载器那一趟才该存在，
  ; 两边条件一多就容易踩「定义了没人用 → warning → 当 error」。
  ; 这里就 14 个字符的包含判断，六行 NSIS 比引一个宏包便宜。
  ${GetParameters} $R0
  StrCpy $R3 0
  pvKeepScan:
    StrCpy $R5 $R0 14 $R3
    StrCmp $R5 "/KEEP_APP_DATA" pvKeepYes
    StrCmp $R5 "" pvKeepNo
    IntOp $R3 $R3 + 1
    Goto pvKeepScan
  pvKeepYes:
    Goto pvKeepEnd
  pvKeepNo:

  ReadRegStr $0 HKCU "Software\阅图" "DataDir"
  ${If} $0 != ""
    !insertmacro PvCleanDataDir "$0"
  ${EndIf}

  ${If} ${FileExists} "$INSTDIR\data-dir.txt"
    FileOpen $2 "$INSTDIR\data-dir.txt" r
    FileReadUTF16LE $2 $3
    FileClose $2
    ${If} $3 != ""
    ${AndIf} $3 != $0
      !insertmacro PvCleanDataDir "$3"
    ${EndIf}
  ${EndIf}

  ; ③ %APPDATA%\阅图 整个目录都是本程序的，可以整棵删。
  RMDir /r "$APPDATA\阅图"

  ; 这条注册表值只在卸载时有用，删完就清掉（别给用户留一个指向已删目录的键）。
  DeleteRegKey HKCU "Software\阅图"

  pvKeepEnd:

  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
!macroend
