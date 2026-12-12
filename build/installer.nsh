; Instalador do PlayMonitor: cuidados com o serviço do Windows (se estiver instalado).

!macro customInit
  ; O motor do serviço roda em outra conta e o instalador (sem administrador)
  ; não consegue fechá-lo. Pede pausa ao serviço (pause.json) e espera ele sair
  ; sozinho, senão a atualização trava com "o app está em execução".
  ReadEnvStr $R0 ProgramData
  IfFileExists "$R0\PlayMonitor\service.json" 0 +4
    FileOpen $R1 "$R0\PlayMonitor\pause.json" w
    FileClose $R1
    Sleep 9000
!macroend

!macro customInstall
  ; Fim da instalação: libera o motor de volta (o serviço religa sozinho se não houver app aberto).
  ReadEnvStr $R0 ProgramData
  Delete "$R0\PlayMonitor\pause.json"
!macroend
