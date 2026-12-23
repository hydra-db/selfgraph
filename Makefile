PYTHON ?= python3
BASE ?= origin/main
STORE ?= kuzu
EXTRAS ?= dev,tokenizer,kuzu,ladybug,falkordb,code,llm

.PHONY: dev test test-store ci precheck probes

dev:
	$(PYTHON) -m pip install -e ".[$(EXTRAS)]"
	cd typescript && npm ci

test:
	SELFGRAPH_TEST_STORES=sqlite $(PYTHON) -m pytest -n auto -q
	cd typescript && SELFGRAPH_TEST_STORES=sqlite npm test

test-store:
	SELFGRAPH_TEST_STORES=$(STORE) $(PYTHON) -m pytest -n auto -q
	cd typescript && SELFGRAPH_TEST_STORES=$(STORE) npm test

ci:
	SELFGRAPH_PY=$(PYTHON) $(PYTHON) -m pre_commit run --all-files
	cd typescript && npm run build
	SELFGRAPH_TEST_STORES=kuzu $(PYTHON) -m pytest -n auto -q
	cd typescript && SELFGRAPH_TEST_STORES=kuzu SELFGRAPH_PY=$(PYTHON) npm test
	$(MAKE) probes

precheck:
	$(PYTHON) scripts/precheck.py --base $(BASE)

probes:
	@fail=0; for p in parity_table plan_apply secret_echo unmerge_order; do \
		echo "===== $$p ====="; \
		$(PYTHON) scripts/probes/$$p.py || fail=1; \
		echo; \
	done; \
	exit $$fail
