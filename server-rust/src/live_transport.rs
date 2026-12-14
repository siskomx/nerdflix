use std::time::Duration;

use axum::{body::Bytes, http::HeaderMap};

use crate::{live::Stream, network};

pub(crate) const TS_PACKET: usize = 188;

pub(crate) struct Transport {
    response: reqwest::Response,
    buffered: Vec<u8>,
    synced: bool,
}

impl Transport {
    pub(crate) async fn open(stream: Stream) -> Result<Self, &'static str> {
        let response = network::get_via(
            stream.url,
            HeaderMap::new(),
            stream.trusted.as_deref(),
            Duration::from_secs(10),
            stream.proxy,
        )
        .await
        .map_err(|_| "the tuner is unavailable")?;
        if !response.status().is_success() {
            return Err("the tuner refused the stream");
        }
        Ok(Self {
            response,
            buffered: Vec::new(),
            synced: false,
        })
    }

    pub(crate) async fn packets(&mut self) -> Result<Option<Bytes>, &'static str> {
        loop {
            let Some(chunk) = self
                .response
                .chunk()
                .await
                .map_err(|_| "the tuner stopped sending data")?
            else {
                return Ok(None);
            };
            self.buffered.extend_from_slice(&chunk);
            if !self.synced {
                if self.buffered.len() < 3 * TS_PACKET {
                    continue;
                }
                let offset = (0..TS_PACKET)
                    .find(|offset| {
                        (0..3).all(|packet| self.buffered[offset + packet * TS_PACKET] == 0x47)
                    })
                    .ok_or("the tuner did not send a direct MPEG transport stream")?;
                self.buffered.drain(..offset);
                self.synced = true;
            }
            let complete = self.buffered.len() / TS_PACKET * TS_PACKET;
            if complete == 0 {
                continue;
            }
            let trailing = self.buffered.split_off(complete);
            let packets = Bytes::from(std::mem::replace(&mut self.buffered, trailing));
            if packets
                .as_chunks::<TS_PACKET>()
                .0
                .iter()
                .any(|packet| packet[0] != 0x47)
            {
                return Err("the tuner sent a damaged MPEG transport stream");
            }
            return Ok(Some(packets));
        }
    }
}
