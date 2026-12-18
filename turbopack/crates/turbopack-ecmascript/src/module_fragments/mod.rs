pub(crate) mod declaration_graph;
pub mod part;

pub(crate) use declaration_graph::compute_ecmascript_declaration_graph;
pub(crate) use part::materialize_ecmascript_split_parts;
pub use part::{EcmascriptModuleSplitAllFacade, EcmascriptModuleSplitPart};
