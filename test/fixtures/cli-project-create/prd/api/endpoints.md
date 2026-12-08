# Endpoints

| Method | Path                 | Answer                |
| ------ | -------------------- | --------------------- |
| GET    | /todos               | 200, list of todos    |
| POST   | /todos               | 201, the created todo |
| POST   | /todos/{id}/complete | 200, the updated todo |
| DELETE | /todos/{id}          | 204                   |
