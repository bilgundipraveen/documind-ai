from fastapi import APIRouter, UploadFile, File
import os
import shutil
import fitz

from pypdf import PdfReader

from app.utils.chunking import chunk_text
from app.utils.vector_store import create_vector_store

router = APIRouter()

# =====================================================
# FOLDERS
# =====================================================

UPLOAD_FOLDER = "uploaded_docs"
IMAGE_FOLDER = "extracted_images"

os.makedirs(UPLOAD_FOLDER, exist_ok=True)
os.makedirs(IMAGE_FOLDER, exist_ok=True)

# =====================================================
# UPLOAD PDF
# =====================================================

@router.post("/upload")
async def upload_pdf(file: UploadFile = File(...)):

    try:

        file_path = os.path.join(
            UPLOAD_FOLDER,
            file.filename
        )

        # =================================================
        # SAVE PDF
        # =================================================

        with open(file_path, "wb") as buffer:
            shutil.copyfileobj(file.file, buffer)

        # =================================================
        # EXTRACT TEXT
        # =================================================

        texts = []
        metadatas = []

        with open(file_path, "rb") as pdf_file:

            reader = PdfReader(
                pdf_file,
                strict=False
            )

            for page_num, page in enumerate(reader.pages):

                page_text = page.extract_text()

                if page_text:

                    chunks = chunk_text(page_text)

                    for chunk in chunks:

                        texts.append(chunk)

                        metadatas.append({
                            "page": page_num + 1,
                            "source": file.filename
                        })

        if not texts:

            return {
                "error": "No readable text found in PDF"
            }

        # =================================================
        # CREATE VECTOR STORE
        # =================================================

        create_vector_store(
            texts,
            metadatas
        )

        # =================================================
        # EXTRACT IMAGES / DIAGRAMS
        # =================================================

        image_paths = []

        pdf_document = fitz.open(file_path)

        for page_index in range(len(pdf_document)):

            page = pdf_document[page_index]

            images = page.get_images(full=True)

            for img_index, img in enumerate(images):

                xref = img[0]

                base_image = pdf_document.extract_image(xref)

                image_bytes = base_image["image"]

                image_ext = base_image["ext"]

                image_name = (
                    f"{file.filename}_page"
                    f"{page_index+1}_{img_index}.{image_ext}"
                )

                image_path = os.path.join(
                    IMAGE_FOLDER,
                    image_name
                )

                with open(image_path, "wb") as img_file:
                    img_file.write(image_bytes)

                image_paths.append(
                    f"http://127.0.0.1:8000/images/{image_name}"
                )

        # =================================================
        # RESPONSE
        # =================================================

        return {
            "message": "PDF uploaded successfully",
            "filename": file.filename,
            "total_chunks": len(texts),
            "images": image_paths
        }

    except Exception as e:

        print("UPLOAD ERROR:", str(e))

        return {
            "error": f"PDF processing failed: {str(e)}"
        }