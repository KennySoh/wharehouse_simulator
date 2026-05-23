FROM python:3.12-slim

COPY --from=ghcr.io/astral-sh/uv:latest /uv /uvx /usr/local/bin/

ENV UV_LINK_MODE=copy \
    UV_COMPILE_BYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

# Deps layer — cache as long as pyproject.toml is unchanged
COPY pyproject.toml ./
RUN uv sync --no-install-project

# Project source
COPY sim_host/ ./sim_host/
COPY scenarios/ ./scenarios/

RUN uv sync

EXPOSE 8765

# Scenario is parameterised so swarm / smoke variants pick up via env:
#   docker compose run -e SCENARIO=scenarios/blue_ocean/uc1a_swarm_20_amrs.yaml sim_host
ENV SCENARIO=scenarios/blue_ocean/uc1a_smoke_single_amr.yaml
CMD ["sh", "-c", "uv run python -m sim_host \"$SCENARIO\""]
