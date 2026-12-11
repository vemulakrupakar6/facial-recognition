"""Research-only face embedding API. Does not implement presentation-attack detection."""
import os
import json
import hmac
import logging
from functools import lru_cache

import cv2
import numpy as np
from fastapi import FastAPI, File, Form, Header, HTTPException, Request, UploadFile, Depends
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from insightface.app import FaceAnalysis

api = FastAPI(title="Internal Face AI - Research Demo")
logger = logging.getLogger("uvicorn.error")


@api.exception_handler(RequestValidationError)
async def log_request_validation(request: Request, exc: RequestValidationError):
    if request.url.path == "/internal/enroll":
        logger.warning("Face enrollment rejected at multipart validation")
    return await request_validation_exception_handler(request, exc)


def require_internal_token(x_internal_token: str = Header(default="")):
    expected = os.environ.get("AI_TOKEN", "")
    if not expected or not hmac.compare_digest(x_internal_token, expected):
        raise HTTPException(status_code=403, detail="FORBIDDEN")


@lru_cache(maxsize=1)
def get_model():
    provider = os.getenv("AI_PROVIDER", "CPUExecutionProvider")
    model = FaceAnalysis(
        name="buffalo_l",
        allowed_modules=["detection", "recognition"],
        providers=[provider, "CPUExecutionProvider"] if provider != "CPUExecutionProvider" else [provider],
    )
    model.prepare(ctx_id=0 if provider == "CUDAExecutionProvider" else -1, det_size=(640, 640))
    return model


def embedding_from_bytes(payload: bytes) -> np.ndarray:
    if not payload or len(payload) > 2_000_000:
        raise HTTPException(status_code=400, detail="INVALID_IMAGE_SIZE")
    image = cv2.imdecode(np.frombuffer(payload, dtype=np.uint8), cv2.IMREAD_COLOR)
    if image is None or image.size == 0:
        raise HTTPException(status_code=400, detail="INVALID_IMAGE")
    height, width = image.shape[:2]
    if height < 160 or width < 160 or height * width > 8_000_000:
        raise HTTPException(status_code=400, detail="INVALID_IMAGE_DIMENSIONS")
    faces = get_model().get(image)
    if len(faces) != 1:
        raise HTTPException(status_code=422, detail="EXACTLY_ONE_FACE_REQUIRED")
    face = faces[0]
    if float(face.det_score) < 0.80:
        raise HTTPException(status_code=422, detail="FACE_DETECTION_UNCERTAIN")
    # Quality and liveness models are not implemented: use demo only with consenting participants.
    embedding = np.asarray(face.normed_embedding, dtype=np.float32)
    if embedding.shape != (512,) or not np.all(np.isfinite(embedding)):
        raise HTTPException(status_code=500, detail="INVALID_MODEL_OUTPUT")
    return embedding / np.linalg.norm(embedding)


@api.get("/health")
def health():
    return {"status": "ok", "model": "buffalo_l", "pretrained": True}


@api.post("/internal/enroll", dependencies=[Depends(require_internal_token)])
async def enroll(images: list[UploadFile] = File(...)):
    if len(images) != 3:
        logger.warning("Face enrollment rejected: reason=THREE_IMAGES_REQUIRED received=%d", len(images))
        raise HTTPException(status_code=400, detail="THREE_IMAGES_REQUIRED")
    vectors = []
    for photo, image in enumerate(images, start=1):
        try:
            vectors.append(embedding_from_bytes(await image.read()))
        except HTTPException as exc:
            logger.warning("Face enrollment rejected: photo=%d reason=%s status=%d", photo, exc.detail, exc.status_code)
            if exc.status_code in (400, 422):
                raise HTTPException(status_code=exc.status_code, detail={"code": exc.detail, "photo": photo}) from exc
            raise
    # Reject obviously incompatible sample sets; threshold is a demo heuristic, not a validated criterion.
    scores = [float(vectors[i] @ vectors[j]) for i in range(3) for j in range(i + 1, 3)]
    if min(scores) < 0.25:
        logger.warning("Face enrollment rejected: reason=ENROLLMENT_SAMPLES_INCONSISTENT")
        raise HTTPException(status_code=422, detail="ENROLLMENT_SAMPLES_INCONSISTENT")
    return {"model": "buffalo_l", "embeddings": [v.tolist() for v in vectors], "acceptedSamples": 3}


@api.post("/internal/identify", dependencies=[Depends(require_internal_token)])
async def identify(images: list[UploadFile] = File(...), gallery: str = Form(...)):
    if len(images) != 1:
        raise HTTPException(status_code=400, detail="ONE_IMAGE_REQUIRED")
    try:
        entries = json.loads(gallery)
        if not isinstance(entries, list) or not (1 <= len(entries) <= 2000):
            raise ValueError("invalid gallery size")
        identities = [str(item["employeeId"]) for item in entries]
        matrix = np.asarray([item["embedding"] for item in entries], dtype=np.float32)
        if matrix.shape != (len(entries), 512) or not np.all(np.isfinite(matrix)):
            raise ValueError("invalid gallery")
        matrix /= np.maximum(np.linalg.norm(matrix, axis=1, keepdims=True), 1e-12)
    except (ValueError, KeyError, TypeError):
        raise HTTPException(status_code=400, detail="INVALID_GALLERY")
    query = embedding_from_bytes(await images[0].read())
    scores = matrix @ query
    # Rank distinct identities (multiple enrollment templates may represent one employee).
    best_by_employee: dict[str, float] = {}
    for employee_id, score in zip(identities, scores):
        best_by_employee[employee_id] = max(best_by_employee.get(employee_id, -1.0), float(score))
    ranked = sorted(best_by_employee.items(), key=lambda item: item[1], reverse=True)
    best_id, best_score = ranked[0]
    runner_up = ranked[1][1] if len(ranked) > 1 else -1.0
    return {"employeeId": best_id, "score": best_score, "margin": best_score - runner_up}
