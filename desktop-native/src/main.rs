use std::{env, path::Path, time::Duration};

use anyhow::{Context, Result, bail};
use nerdflix_agent::{
    optical::{self, DiscImport, DiscSelection},
    run_helper_command, sharing, transfer,
};
use nerdflix_client::http_origin;
use reqwest::Client;

#[tokio::main]
async fn main() -> Result<()> {
    let args = env::args().skip(1).collect::<Vec<_>>();
    if let [flag, data] = args.as_slice()
        && flag == "--device-library"
    {
        return nerdflix_agent::device::stdio(std::path::PathBuf::from(data.as_str())).await;
    }
    if args.is_empty() || args[0] == "--help" {
        println!(
            "nerdflix-agent share CONFIG | libraries SERVER | upload SERVER LIBRARY FILE... | scan SERVER"
        );
        println!(
            "nerdflix-agent discover | discover-tuners | tools | drives | inspect PATH | play TYPE SOURCE | disc-info DRIVE | rip-cd DRIVE OUTPUT | rip-video DRIVE OUTPUT TITLE..."
        );
        println!(
            "nerdflix-agent import-disc SERVER LIBRARY DRIVE audio | import-disc SERVER LIBRARY DRIVE video TITLE..."
        );
        return Ok(());
    }
    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(8))
        .build()?;
    if let Some(result) = run_helper_command(&client, &args).await {
        return result;
    }
    if args.len() < 2 {
        bail!("a server address or configuration is required; run with --help for usage");
    }
    if args[0] == "share" && args.len() == 2 {
        let config = tokio::fs::read(&args[1])
            .await
            .context("read sharing configuration")?;
        let config = serde_json::from_slice(&config).context("decode sharing configuration")?;
        let token = token("NERDFLIX_AGENT_KEY")?;
        return tokio::select! {
            result = sharing::run(client, config, token, |status| eprintln!("{status}")) => result,
            result = tokio::signal::ctrl_c() => Ok(result?),
        };
    }

    let base = http_origin(&args[1]).context("expected an HTTP(S) server address")?;
    let token = token("NERDFLIX_ADMIN_TOKEN")?;
    if args[0] == "import-disc" {
        let (library, drive, selection) = match &args[2..] {
            [library, drive, mode] if mode == "audio" => {
                (library, drive, DiscSelection::Audio { eject: true })
            }
            [library, drive, mode, titles @ ..] if mode == "video" && !titles.is_empty() => {
                let titles = titles
                    .iter()
                    .map(|title| title.parse::<u32>())
                    .collect::<std::result::Result<Vec<_>, _>>()?;
                (
                    library,
                    drive,
                    DiscSelection::Video {
                        titles,
                        name: None,
                        season: 1,
                        first_episode: 1,
                    },
                )
            }
            _ => bail!("expected a library, drive, and audio or video title numbers"),
        };
        let library = library.parse().context("expected a numeric library ID")?;
        let (stop, cancelled) = tokio::sync::watch::channel(false);
        let listener = tokio::spawn(async move {
            if tokio::signal::ctrl_c().await.is_ok() {
                let _ = stop.send(true);
            }
        });
        let result = optical::import_disc(
            &client,
            DiscImport {
                base: &base,
                token: &token,
                library,
                drive,
                selection,
            },
            cancelled,
            |message| eprintln!("{message}"),
        )
        .await;
        listener.abort();
        println!("Imported {} file(s) and ran a library scan.", result?);
        return Ok(());
    }
    let operation = async {
        match args[0].as_str() {
            "libraries" if args.len() == 2 => {
                println!("{}", transfer::libraries(&client, &base, &token).await?)
            }
            "scan" if args.len() == 2 => {
                println!("{}", transfer::scan(&client, &base, &token).await?)
            }
            "upload" if args.len() >= 4 => {
                let library = args[2].parse().context("expected a numeric library ID")?;
                for path in &args[3..] {
                    let result = transfer::upload(
                        &client,
                        &base,
                        &token,
                        library,
                        Path::new(path),
                        |sent, size| {
                            eprintln!("Uploaded {sent}/{size} bytes");
                        },
                    )
                    .await?;
                    println!("{result}");
                }
                println!("{}", transfer::scan(&client, &base, &token).await?);
            }
            _ => bail!("invalid arguments; run with --help for usage"),
        }
        Ok(())
    };
    tokio::select! {
        result = operation => result,
        result = tokio::signal::ctrl_c() => { result?; bail!("cancelled") }
    }
}

fn token(name: &str) -> Result<String> {
    let value = env::var(name).with_context(|| format!("set {name} in the environment"))?;
    anyhow::ensure!(!value.trim().is_empty(), "{name} must not be empty");
    Ok(value)
}
