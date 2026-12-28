mod eval;
mod loader;
mod nifti_write;
mod phantom;
mod registry;
mod resample;
mod volume;

pub use loader::{DEFAULT_MAX_SUBSTEPS, Phantom, Tissue};
pub use phantom::{
    BiftiPhantom, BiftiTissue, MoveTo, NiftiMapping, NiftiRef, Patient, PatientPosition,
    PhantomSystem, PhantomUnits, ResliceTo, TissueProperties, TissueProperty,
};
pub use registry::{Author, Catalog, Collection, PhantomEntry, PhantomGroup, Registry};
pub use volume::{Volume, VolumeData, VolumeDataElement};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("file error: {0}")]
    FileError(#[from] std::io::Error),
    #[error("json error: {0}")]
    JsonError(#[from] serde_json::Error),
    #[error("path error: failed to determine the directory of the specified file")]
    NoParent,
    #[error("nifti error: {0}")]
    NiftiError(#[from] nifti::NiftiError),
    #[error("index error: tried to index {index} in 4D NIfTI, but data has shape {shape:?}")]
    IndexError { index: usize, shape: Vec<u16> },
    #[error("type error: nifti has unsupported type {0}")]
    UnsupportedDataType(String),
    #[error("eval error: failed to parse '{func}': {error}")]
    EvalError { func: String, error: String },
    #[error("save error: {0}")]
    SaveError(String),
    #[cfg(feature = "download")]
    #[error("ureq error: {0}")]
    UreqError(#[from] ureq::Error),
    #[error("registry error: collection {0} does not exist")]
    CollectionLookupError(String),
    #[error("registry error: phantom {phantom} does not exist in collection {collection}")]
    PhantomLookupError { collection: String, phantom: String },
    #[error("registry error: {0} is not a Zenodo DOI")]
    InvalidDoi(String),
}
