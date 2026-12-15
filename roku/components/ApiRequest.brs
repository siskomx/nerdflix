sub init()
    m.top.functionName = "requestApi"
end sub

sub requestApi()
    request = m.top.request
    port = CreateObject("roMessagePort")
    transfer = CreateObject("roUrlTransfer")
    transfer.SetMessagePort(port)
    transfer.SetCertificatesFile("common:/certs/ca-bundle.crt")
    transfer.SetUrl(request.url)
    transfer.AddHeader("Content-Type", "application/json")
    if request.token <> "" then transfer.AddHeader("Authorization", "Bearer " + request.token)
    if request.method = "DELETE" then transfer.SetRequest("DELETE")
    result = { code: 0, body: invalid }
    if transfer.AsyncPostFromString(FormatJson(request.body))
        event = Wait(5500, port)
        if Type(event) = "roUrlEvent"
            result.code = event.GetResponseCode()
            result.body = ParseJson(event.GetString())
        else
            transfer.AsyncCancel()
        end if
    end if
    m.top.response = result
end sub
