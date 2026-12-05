#ifndef STORE_API_H
#define STORE_API_H

#include <string>

#define STORE_EXPORT
#define STORE_INLINE inline
#define GUARDED_BY(x)

namespace store {

class STORE_EXPORT Table {
 public:
  Table();
  void Add(const std::string& key);
  int Count() const;
  int Size() const { return count_; }

 private:
  struct Rep;
  Rep* rep_ GUARDED_BY(mu_);
  int count_;
};

std::string TableName(const std::string& base);

}  // namespace store

#endif
