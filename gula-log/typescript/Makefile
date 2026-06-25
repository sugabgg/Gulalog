.PHONY: build build:all start stop status test clean

# Build TypeScript (requires proto already generated)
build:
	npm run build

# Full build: regenerate proto → descriptors → TypeScript
build\:all:
	npm run build:all

# Start the plugin (Canopy must be running first)
start: build
	./pluginctl.sh start

stop:
	./pluginctl.sh stop

status:
	./pluginctl.sh status

# Run integration tests (requires canopy start and plugin running)
test:
	cd tutorial && npm install && npx tsx src/rpc_test.ts

# Run only transaction tests
test\:tx:
	cd tutorial && npx tsx src/rpc_test.ts transactions

clean:
	rm -rf dist tutorial/dist
