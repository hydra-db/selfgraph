#include "store/api.h"
#include "store/util.h"

namespace store {

struct Table::Rep {
  int mu GUARDED_BY(é_lock);
  int Weight() const { return 1; }
};

Table::Table() : rep_(nullptr), count_(0) {}

void Table::Add(const std::string& key) {
  count_ += rep_->Weight();
}

STORE_INLINE int
Table::Count() const {
  return Clamp(count_);
}

int Table::Size(int scale) const { return count_ * scale; }

std::string TableName(const std::string& base) { return base + ".tbl"; }

}  // namespace store
