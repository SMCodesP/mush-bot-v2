//! Optional Docker backend (feature `docker`).
//!
//! The supervisor itself is transport-agnostic: workers are managed over HTTP.
//! When compiled with `--features docker` and enabled at runtime, it can also
//! start/stop/restart the container that hosts a worker. That is useful for a
//! crashed worker whose HTTP endpoint is dead and cannot be asked to restart
//! itself.

use std::fmt;

#[derive(Debug)]
pub enum DockerError {
    Unavailable(String),
    Command(String),
}

impl fmt::Display for DockerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            DockerError::Unavailable(msg) => write!(f, "docker unavailable: {msg}"),
            DockerError::Command(msg) => write!(f, "docker command failed: {msg}"),
        }
    }
}

impl std::error::Error for DockerError {}

#[cfg(feature = "docker")]
pub struct DockerBackend {
    docker: bollard::Docker,
}

#[cfg(feature = "docker")]
impl DockerBackend {
    pub fn connect() -> Result<Self, DockerError> {
        let docker = bollard::Docker::connect_with_local_defaults()
            .map_err(|e| DockerError::Unavailable(e.to_string()))?;
        Ok(Self { docker })
    }

    pub async fn start(&self, container: &str) -> Result<(), DockerError> {
        self.docker
            .start_container(container, None)
            .await
            .map(|_| ())
            .map_err(|e| DockerError::Command(format!("start: {e}")))
    }

    pub async fn stop(&self, container: &str) -> Result<(), DockerError> {
        self.docker
            .stop_container(container, None)
            .await
            .map(|_| ())
            .map_err(|e| DockerError::Command(format!("stop: {e}")))
    }

    pub async fn restart(&self, container: &str) -> Result<(), DockerError> {
        self.docker
            .restart_container(container, None)
            .await
            .map_err(|e| DockerError::Command(format!("restart: {e}")))
    }
}

#[cfg(not(feature = "docker"))]
pub struct DockerBackend;

#[cfg(not(feature = "docker"))]
impl DockerBackend {
    pub fn connect() -> Result<Self, DockerError> {
        Err(DockerError::Unavailable(
            "binary was built without the `docker` feature".into(),
        ))
    }

    pub async fn start(&self, _container: &str) -> Result<(), DockerError> {
        Err(DockerError::Unavailable("docker feature disabled".into()))
    }

    pub async fn stop(&self, _container: &str) -> Result<(), DockerError> {
        Err(DockerError::Unavailable("docker feature disabled".into()))
    }

    pub async fn restart(&self, _container: &str) -> Result<(), DockerError> {
        Err(DockerError::Unavailable("docker feature disabled".into()))
    }
}
