; A small AutoIt script for the integration tests. Comments like this one are not
; stored in compiled scripts, so the tests never look for them.
#NoTrayIcon

Global Const $OWNER = "decompilator"
Global $g_iBalance = 0

Func Deposit($iAmount)
	If $iAmount <= 0 Then
		ConsoleWrite("deposit must be positive" & @CRLF)
		SetError(1)
		Return 0
	EndIf
	$g_iBalance += $iAmount
	Return $g_iBalance
EndFunc

Func Describe()
	Local $sText = $OWNER & ": " & $g_iBalance
	For $i = 1 To 3
		$sText &= "."
	Next
	Return $sText
EndFunc

Deposit(42)
ConsoleWrite(Describe() & @CRLF)
; Never runs; Aut2Exe embeds the file all the same.
If False Then FileInstall("payload.txt", @TempDir & "\decompilator-payload.txt")
