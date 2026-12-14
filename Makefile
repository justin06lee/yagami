PREFIX ?= $(HOME)/.local
BIN    := $(PREFIX)/bin/yagami

.PHONY: all build install update

all: build install

build:
	bun install
	bun run build

install:
	@mkdir -p $(PREFIX)/bin
	@chmod +x dist/cli.js
	@ln -sf $(CURDIR)/dist/cli.js $(BIN)
	@echo "installed $(BIN) -> $(CURDIR)/dist/cli.js"

update:
	rm -f $(BIN)
	$(MAKE) build install
