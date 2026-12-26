mod parser;
mod source;

#[cfg(target_arch = "wasm32")]
pub use source::{LogSource, LogView};

use wasm_bindgen::prelude::*;

#[wasm_bindgen(start)]
pub fn init() {
    std::panic::set_hook(Box::new(console_error_panic_hook::hook));
}
