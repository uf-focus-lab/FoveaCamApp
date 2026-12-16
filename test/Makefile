build: configure
	@cmake --build build -j
	@cd build && ctest --output-on-failure

configure:
	@cmake -S . -B build

clean:
	@rm -rf build .cache

.PHONY: build configure clean
