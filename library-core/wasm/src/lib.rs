use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn batch(input: &str) -> String {
    nerdflix_library_core::dispatch_json(input)
}
