export interface BlogPost {
  id: string;
  url: string;
}

export interface BlogPostResponse {
  status: 'success' | 'error';
  data: BlogPost[];
  timestamp: string;
}

export interface ApiError {
  status: 'error';
  message: string;
  statusCode: number;
}
