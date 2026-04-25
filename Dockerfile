FROM node:18-slim

# Install system dependencies (canvas, ffmpeg)
RUN apt-get update && apt-get install -y \
    fontconfig \
    fonts-dejavu-core \
    libcairo2-dev \
    libjpeg-dev \
    libpango1.0-dev \
    libgif-dev \
    librsvg2-dev \
    ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy package files first for better caching
COPY package*.json ./
RUN npm install --include=dev

# Copy app files
COPY . .

# Start
CMD ["npm", "run", "start"]
