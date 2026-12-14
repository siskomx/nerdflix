use std::{
    net::{IpAddr, SocketAddr},
    time::Duration,
};

use reqwest::{
    Client, Response,
    header::{HeaderMap, LOCATION},
};
use url::{Host, Url};

pub fn http_url(input: &str) -> Result<Url, &'static str> {
    let url = Url::parse(input).map_err(|_| "bad URL")?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("only http(s) URLs");
    }
    if url.host().is_none() || !url.username().is_empty() || url.password().is_some() {
        return Err("address not allowed");
    }
    Ok(url)
}

pub fn public_ip(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => !matches!(
            address.octets(),
            [0 | 10 | 127 | 224..=255, ..]
                | [100, 64..=127, ..]
                | [169, 254, ..]
                | [172, 16..=31, ..]
                | [192, 168, ..]
                | [192, 0, 0 | 2, ..]
                | [198, 18 | 19, ..]
                | [198, 51, 100, ..]
                | [203, 0, 113, ..]
        ),
        IpAddr::V6(address) => {
            if let Some(ip4) = address.to_ipv4_mapped() {
                return public_ip(IpAddr::V4(ip4));
            }
            let parts = address.segments();
            (0x2000..0x4000).contains(&parts[0])
                && !matches!(parts, [0x2001, 0x0db8 | 0, ..] | [0x2002, ..])
        }
    }
}

fn local_domain(name: &str) -> bool {
    let name = name.trim_end_matches('.');
    !name.contains('.')
        || [
            ".localhost",
            ".local",
            ".internal",
            ".lan",
            ".test",
            ".invalid",
        ]
        .iter()
        .any(|suffix| name.ends_with(suffix))
}

pub fn host_is_public(url: &Url) -> bool {
    match url.host() {
        Some(Host::Domain(host)) => !local_domain(host),
        Some(Host::Ipv4(address)) => public_ip(IpAddr::V4(address)),
        Some(Host::Ipv6(address)) => public_ip(IpAddr::V6(address)),
        None => false,
    }
}

pub async fn client_for(
    url: &Url,
    trusted_host: Option<&str>,
    timeout: Duration,
) -> Result<Client, &'static str> {
    client_via(url, trusted_host, timeout, None).await
}

pub(crate) async fn client_via(
    url: &Url,
    trusted_host: Option<&str>,
    timeout: Duration,
    proxy: Option<&str>,
) -> Result<Client, &'static str> {
    let trusted = proxy.is_none() && trusted_host.is_some_and(|host| url.host_str() == Some(host));
    let port = url.port_or_known_default().ok_or("bad URL")?;
    let mut client = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(timeout)
        .read_timeout(timeout);
    match url.host().ok_or("bad URL")? {
        Host::Domain(host) => {
            if !trusted && local_domain(host) {
                return Err("address not allowed");
            }
            let addresses: Vec<SocketAddr> =
                tokio::time::timeout(timeout, tokio::net::lookup_host((host, port)))
                    .await
                    .map_err(|_| "timed out")?
                    .map_err(|_| "address not allowed")?
                    .collect();
            if addresses.is_empty()
                || (!trusted && addresses.iter().any(|addr| !public_ip(addr.ip())))
            {
                return Err("address not allowed");
            }
            client = client.resolve_to_addrs(host, &addresses);
        }
        Host::Ipv4(ip) if !trusted && !public_ip(IpAddr::V4(ip)) => {
            return Err("address not allowed");
        }
        Host::Ipv6(ip) if !trusted && !public_ip(IpAddr::V6(ip)) => {
            return Err("address not allowed");
        }
        _ => {}
    }
    if let Some(proxy) = proxy {
        client = client.proxy(reqwest::Proxy::all(proxy).map_err(|_| "invalid live proxy")?);
    }
    client.build().map_err(|_| "network unavailable")
}

pub async fn get(
    url: Url,
    headers: HeaderMap,
    trusted_host: Option<&str>,
    timeout: Duration,
) -> Result<Response, &'static str> {
    get_via(url, headers, trusted_host, timeout, None).await
}

pub async fn get_via(
    mut url: Url,
    headers: HeaderMap,
    trusted_host: Option<&str>,
    timeout: Duration,
    proxy: Option<&str>,
) -> Result<Response, &'static str> {
    for _ in 0..=5 {
        let client = client_via(&url, trusted_host, timeout, proxy).await?;
        let response = client
            .get(url.clone())
            .headers(headers.clone())
            .send()
            .await
            .map_err(|error| {
                if error.is_timeout() {
                    "timed out"
                } else {
                    "request failed"
                }
            })?;
        if !response.status().is_redirection() {
            return Ok(response);
        }
        let Some(location) = response
            .headers()
            .get(LOCATION)
            .and_then(|location| location.to_str().ok())
        else {
            return Ok(response);
        };
        let next = url.join(location).map_err(|_| "bad redirect URL")?;
        url = http_url(next.as_str())?;
    }
    Err("too many redirects")
}

pub async fn read(mut response: Response, limit: usize) -> Result<Vec<u8>, &'static str> {
    let mut output = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "response was interrupted")?
    {
        if output.len() + chunk.len() > limit {
            return Err("response too large");
        }
        output.extend(chunk);
    }
    Ok(output)
}
